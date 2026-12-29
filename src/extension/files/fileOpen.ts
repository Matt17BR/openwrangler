import { randomUUID } from "node:crypto";
import * as path from "path";
import * as vscode from "vscode";
import type { ColumnSchema, DataBackend, RLibrary, SessionSource } from "../../shared/protocol";
import { engineLabel, isLakehouseSource, isRemoteSource } from "../../shared/protocol";
import { DEFAULT_REMOTE_TIMEOUT_MS, remoteSourceLabel, validateRemoteSourceInput } from "../../shared/remoteSources";
import { parseClipboardTable } from "../../shared/clipboardTable";
import { datasetGlobExtension, isValidDatasetGlob, splitDatasetGlobPattern } from "../../shared/datasets";
import {
  createSavedRecipe,
  decodeSavedRecipe,
  MAX_RECIPE_NAME_CHARACTERS,
  recipeOwnEngine,
  recipeStepSummary,
  recipeSupportsEngine,
  type RecipePlan,
  type SavedRecipe
} from "../../shared/recipes";
import type { FileEngine } from "../../shared/operations";
import {
  FileBackendUnavailableError,
  type CancellationTokenLike,
  type FilePlanColumnMappingRequest,
  type FilePlanOpenContext,
  type OpenWranglerBridge
} from "../dataBridge";
import { OpenWranglerPanel } from "../webviewPanel";
import { escapeHtml } from "../escapeHtml";
import { configuredRLibrary, getSetting } from "../configuration";
import { formatQuickPickName } from "../quickPickName";
import { confirmedFileConfiguration } from "./confirmedFileConfigurations";
import { explorerDatabaseObjectTarget, rememberExplorerDatabase } from "./databaseExplorerStore";
import { createClipboardScratchTable } from "./clipboardScratchTable";
import { createSampleDatasetScratch } from "./sampleDataset";
import { CUSTOM_EDITOR_IDS } from "./customEditorIds";
import { detectImportOptions } from "./importOptions";
import { deleteStoredRecipe, loadSavedRecipes, saveStoredRecipe } from "../recipes/recipeStore";
import { captureSessionSourceProtection, confirmSessionSourceProtection } from "./safeFileExport";

type FileDataBackend = Extract<DataBackend, "polars" | "duckdb" | "pandas" | "r">;
export type RFileBridgeFactory = (
  source: SessionSource,
  bindDelegate?: (delegate: OpenWranglerBridge) => OpenWranglerBridge
) => Promise<OpenWranglerBridge>;

async function selectFileBridge(
  source: SessionSource,
  backend: FileDataBackend | undefined,
  pythonBridge: OpenWranglerBridge,
  createRBridge: RFileBridgeFactory | undefined,
  cancellation?: CancellationTokenLike
): Promise<{ bridge: OpenWranglerBridge; backend: FileDataBackend | undefined; isCurrent(): boolean }> {
  const current = (): boolean => vscode.workspace.isTrusted && !cancellation?.isCancellationRequested;
  const preflight =
    backend === undefined && createRBridge && !isRemoteSource(source) && !isLakehouseSource(source)
      ? await pythonBridge.prepareFileAutoFallback?.(source, { cancellation })
      : undefined;
  const fallback = preflight && !("kind" in preflight) ? preflight : undefined;
  if (backend !== "r" && !fallback)
    return { bridge: pythonBridge, backend, isCurrent: () => !cancellation?.isCancellationRequested };
  if (!current() || (fallback && !fallback.isCurrent()))
    throw new Error("The file runtime selection changed. Open the file again.");
  if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
  try {
    return {
      bridge: await createRBridge(source),
      backend: "r",
      isCurrent: () => current() && (!fallback || fallback.isCurrent())
    };
  } catch (error) {
    if (fallback && error instanceof FileBackendUnavailableError)
      return { bridge: pythonBridge, backend, isCurrent: () => current() && fallback.isCurrent() };
    throw error;
  }
}

/** Ask which selected-file column replaces each unmatched plan column, then confirm the complete mapping. */
async function chooseFilePlanColumnMapping(
  request: FilePlanColumnMappingRequest,
  cancellation: CancellationTokenLike | undefined
): Promise<ReadonlyMap<string, string> | undefined> {
  const dismiss = new vscode.CancellationTokenSource();
  const subscription = cancellation?.onCancellationRequested(() => dismiss.cancel());
  try {
    return await chooseColumns(request, dismiss.token);
  } finally {
    subscription?.dispose();
    dismiss.dispose();
  }
}

async function chooseColumns(
  request: FilePlanColumnMappingRequest,
  cancellation: vscode.CancellationToken
): Promise<ReadonlyMap<string, string> | undefined> {
  const mapping = new Map<string, ColumnSchema>();
  for (const [index, original] of request.unmatched.entries()) {
    if (cancellation.isCancellationRequested) return undefined;
    const used = new Set([...mapping.values()].map((column) => column.id));
    const choices = request.candidates
      .filter((column) => !used.has(column.id) && column.type === original.type && column.rawType === original.rawType)
      .map((column) => ({ label: formatQuickPickName(column.name), description: column.rawType, column }));
    const picked =
      choices.length === 1
        ? choices[0]
        : await vscode.window.showQuickPick(
            choices,
            {
              title: `Match Plan Columns (${index + 1} of ${request.unmatched.length})`,
              placeHolder: `Choose the column in the selected file that replaces “${original.name}”`,
              ignoreFocusOut: true
            },
            cancellation
          );
    if (!picked) return undefined;
    mapping.set(original.id, picked.column);
  }
  if (cancellation.isCancellationRequested) return undefined;
  const detail = request.unmatched
    .map((original) => `“${original.name}” uses “${mapping.get(original.id)!.name}”`)
    .join("\n");
  const answer = await vscode.window.showInformationMessage(
    "Copy the plan with these column matches?",
    { modal: true, detail },
    "Use Matches"
  );
  if (answer !== "Use Matches") return undefined;
  return new Map([...mapping].map(([id, column]) => [id, column.id]));
}

export class OpenWranglerCustomEditorProvider implements vscode.CustomReadonlyEditorProvider {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly bridge: OpenWranglerBridge,
    private readonly createRBridge?: RFileBridgeFactory
  ) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return {
      uri,
      dispose: () => undefined
    };
  }

  async resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel,
    token: vscode.CancellationToken
  ): Promise<void> {
    if (token.isCancellationRequested) return;
    if (document.uri.scheme !== "untitled" && !supportedSchemes.has(document.uri.scheme)) {
      // Diffs and Git views open the original side in the default editor too. Closing it would close the whole diff.
      webviewPanel.webview.options = { enableScripts: false, localResourceRoots: [] };
      webviewPanel.webview.html = unsupportedLocationHtml(document.uri);
      return;
    }
    const defaultLibrary = configuredRLibrary(document.uri);
    const valid = await validateFileTarget(document.uri, false, token);
    if (token.isCancellationRequested) return;
    if (!valid) {
      webviewPanel.dispose();
      return;
    }
    const confirmed = confirmedFileConfiguration(this.context.workspaceState, document.uri);
    const importOptions = confirmed?.importOptions ?? (await detectImportOptions(document.uri));
    if (token.isCancellationRequested) return;
    const source = fileSource(document.uri, importOptions);
    const configuredBackend = getConfiguredBackend();
    const backend = confirmed?.backend ?? backendPin(configuredBackend);
    let selected: Awaited<ReturnType<typeof selectFileBridge>> | undefined;
    let handedOff = false;
    try {
      selected = await selectFileBridge(
        source,
        backend as FileDataBackend | undefined,
        this.bridge,
        this.createRBridge,
        token
      );
      if (token.isCancellationRequested) return;
      if (!selected.isCurrent()) throw new Error("The file runtime selection changed. Open the file again.");
      new OpenWranglerPanel(
        webviewPanel,
        this.context,
        selected.bridge,
        source,
        selected.backend,
        true,
        confirmed?.backendPreference ?? configuredBackend,
        undefined,
        selected.backend === "r" ? (confirmed?.rLibrary ?? defaultLibrary) : undefined
      );
      handedOff = true;
    } catch (error) {
      if (!token.isCancellationRequested) {
        await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        webviewPanel.dispose();
      }
    } finally {
      if (!handedOff && selected && selected.bridge !== this.bridge) selected.bridge.onIdle?.();
    }
  }
}

export interface RecipeFileCommandService {
  readonly applyRecipePlan: (
    plan: RecipePlan,
    options?: import("../recipes/productionPipelineCommands").ApplyPlanOptions
  ) => Promise<boolean>;
}

export const registerFileCommands = (
  context: vscode.ExtensionContext,
  bridge: OpenWranglerBridge,
  createRBridge?: RFileBridgeFactory
): RecipeFileCommandService => {
  let disposed = false;
  const scratchCleanups = new Set<() => Promise<void>>();
  const openSource = async (
    source: SessionSource,
    backendPreference: FileDataBackend | "auto",
    isCurrent: () => boolean = () => true,
    rLibrary?: RLibrary,
    lifecycle?: {
      readonly onPanelDispose?: () => void | Promise<void>;
      readonly cleanup?: () => Promise<void>;
    }
  ): Promise<void> => {
    const cleanupOnFailure = async (): Promise<void> => {
      try {
        await lifecycle?.cleanup?.();
      } catch {
        // A temporary-file cleanup failure must not mask the original open failure.
      }
    };
    if (!isCurrent()) {
      await cleanupOnFailure();
      return;
    }
    const library = rLibrary ?? configuredRLibrary(source.uri ? vscode.Uri.parse(source.uri) : undefined);
    let selected: Awaited<ReturnType<typeof selectFileBridge>> | undefined;
    let handedOff = false;
    try {
      selected = await selectFileBridge(source, backendPin(backendPreference), bridge, createRBridge, {
        get isCancellationRequested() {
          return !isCurrent();
        },
        onCancellationRequested: () => ({ dispose: () => undefined })
      });
      if (!isCurrent()) return;
      if (!selected.isCurrent()) throw new Error("The file runtime selection changed. Open the file again.");
      if (lifecycle?.onPanelDispose) {
        OpenWranglerPanel.create(
          context,
          selected.bridge,
          source,
          selected.backend,
          backendPreference,
          undefined,
          selected.backend === "r" ? library : undefined,
          lifecycle.onPanelDispose
        );
      } else {
        OpenWranglerPanel.create(
          context,
          selected.bridge,
          source,
          selected.backend,
          backendPreference,
          undefined,
          selected.backend === "r" ? library : undefined
        );
      }
      handedOff = true;
    } catch (error) {
      if (isCurrent()) await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (!handedOff) await cleanupOnFailure();
      if (!handedOff && selected && selected.bridge !== bridge) selected.bridge.onIdle?.();
    }
  };
  context.subscriptions.push(
    OpenWranglerPanel.registerFileEngineBridges(async (source, engine) => {
      if (engine.backend !== "r") return bridge;
      if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
      return createRBridge(source);
    })
  );
  const databaseOpens = new Set<vscode.CancellationTokenSource>();
  context.subscriptions.push({
    dispose: () => {
      disposed = true;
      for (const attempt of databaseOpens) attempt.cancel();
      for (const cleanup of scratchCleanups) {
        scratchCleanups.delete(cleanup);
        void cleanup();
      }
    }
  });
  const datasetImportOptions = (glob: string): NonNullable<SessionSource["importOptions"]> => {
    const streaming = getSetting<unknown>("datasetStreaming", true);
    const configuredMemory = getSetting<unknown>("datasetMemoryLimitMb", 2048);
    const memoryLimitMb =
      typeof configuredMemory === "number" &&
      Number.isInteger(configuredMemory) &&
      configuredMemory >= 64 &&
      configuredMemory <= 65_536
        ? configuredMemory
        : 2048;
    return {
      glob,
      streaming: streaming !== false,
      memoryLimitMb,
      ...(datasetGlobExtension(glob) === "parquet" ? { hivePartitioning: true } : {})
    };
  };
  const validateDatasetFolder = async (uri: vscode.Uri): Promise<boolean> => {
    if (uri.scheme !== "file") {
      await vscode.window.showWarningMessage("Choose a local dataset folder.");
      return false;
    }
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if ((stat.type & vscode.FileType.Directory) === 0) {
        await vscode.window.showWarningMessage("Choose a dataset folder, not a data file.");
        return false;
      }
    } catch {
      await vscode.window.showErrorMessage(`Open Wrangler could not access ${uri.toString()}.`);
      return false;
    }
    return true;
  };
  const openDatasetSource = async (folder: vscode.Uri, glob: string): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showInformationMessage("Trust this workspace before opening a dataset folder.");
      return;
    }
    if (!(await validateDatasetFolder(folder))) return;
    const source: SessionSource = {
      kind: "file",
      label: path.basename(folder.fsPath),
      path: folder.fsPath,
      uri: folder.toString(),
      importOptions: datasetImportOptions(glob)
    };
    await openSource(source, getConfiguredBackend());
  };
  const promptCustomRelativeGlob = async (): Promise<string | undefined> => {
    const value = await vscode.window.showInputBox({
      title: "Dataset Glob Pattern",
      prompt:
        "Enter a portable pattern relative to the dataset folder, such as **/*.parquet or year=*/month=*/*.parquet.",
      value: "**/*.parquet",
      ignoreFocusOut: true,
      validateInput: (candidate) =>
        isValidDatasetGlob(candidate.trim())
          ? undefined
          : "Enter a relative .parquet, .csv, or .tsv pattern without .., backslashes, or an absolute path."
    });
    return value === undefined ? undefined : value.trim();
  };

  const databasePreferenceWithR = (): FileDataBackend | "auto" => {
    const configured = getConfiguredBackend();
    return configured === "pandas" || configured === "duckdb" || configured === "r" ? configured : "auto";
  };
  const databasePreferencePython = (): FileDataBackend | "auto" => {
    const configured = getConfiguredBackend();
    return configured === "polars" || configured === "duckdb" ? configured : "auto";
  };
  const runDatabaseProgress = async <T>(
    title: string,
    attempt: vscode.CancellationTokenSource,
    run: (token: vscode.CancellationToken) => Promise<T | undefined>
  ): Promise<T | undefined> =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, cancellation) => {
        const subscription = cancellation.onCancellationRequested(() => attempt.cancel());
        try {
          return await run(attempt.token);
        } finally {
          subscription.dispose();
        }
      }
    );

  const openDuckDBTableFlow = async (
    selected: vscode.Uri,
    preset:
      | {
          readonly schema: string;
          readonly name: string;
          readonly join?: { readonly schema: string; readonly name: string };
        }
      | undefined,
    attempt: vscode.CancellationTokenSource
  ): Promise<void> => {
    const token = attempt.token;
    if (disposed || token.isCancellationRequested) return;
    if (selected.scheme !== "file") {
      await vscode.window.showWarningMessage("Choose a local DuckDB database file.");
      return;
    }
    if (!(await validateRegularFileTarget(selected, token))) return;
    const protection = await captureSessionSourceProtection([selected]);
    if (!protection.available) {
      await vscode.window.showWarningMessage("Could not identify this database file. Choose it again.");
      return;
    }
    const source = fileSource(selected);
    const discovered = await runDatabaseProgress("Reading DuckDB tables", attempt, async (runToken) =>
      disposed ? undefined : bridge.discoverDuckDBTables?.(source, { cancellation: runToken })
    );
    if (disposed || token.isCancellationRequested || !discovered) return;
    if ("kind" in discovered) {
      await vscode.window.showErrorMessage(discovered.message);
      return;
    }
    const current = async (): Promise<boolean> => {
      const confirmed = await confirmSessionSourceProtection(protection);
      return confirmed.available && discovered.isCurrent() && !disposed && !token.isCancellationRequested;
    };
    if (!(await current())) {
      await vscode.window.showWarningMessage("The database file or Python runtime changed. Choose the database again.");
      return;
    }
    if (discovered.tables.length === 0) {
      await vscode.window.showInformationMessage("This DuckDB database has no user tables or views.");
      return;
    }
    let chosenTable: (typeof discovered.tables)[number] | undefined;
    if (preset) {
      chosenTable = discovered.tables.find((table) => table.schema === preset.schema && table.name === preset.name);
      if (!chosenTable) {
        await vscode.window.showWarningMessage(
          "The selected DuckDB table or view is no longer available. Refresh the database explorer and try again."
        );
        return;
      }
    } else {
      const choice = await vscode.window.showQuickPick(
        discovered.tables.map((table) => ({
          label: formatQuickPickName(table.name),
          description: `${table.kind === "view" ? "View" : "Table"} · Schema: ${formatQuickPickName(table.schema)}`,
          detail: table.kind === "view" ? "Runs the view once and shows a fixed copy of its rows." : undefined,
          table
        })),
        {
          title: "Open DuckDB Table",
          placeHolder: "Search shown names (JSON escapes). Database writers are blocked until the viewer closes.",
          matchOnDescription: true
        },
        token
      );
      if (!choice || disposed || token.isCancellationRequested) return;
      chosenTable = choice.table;
    }
    if (!(await current())) {
      await vscode.window.showWarningMessage("The database file or Python runtime changed. Choose the database again.");
      return;
    }
    void rememberExplorerDatabase(context.workspaceState, selected.fsPath).catch(() => undefined);
    const selectedSource: SessionSource = {
      ...source,
      importOptions: {
        duckdbSchema: chosenTable.schema,
        duckdbTable: chosenTable.name,
        ...(preset?.join ? { duckdbJoinSchema: preset.join.schema, duckdbJoinTable: preset.join.name } : {})
      }
    };
    let initialOpenComplete = false;
    const scopedBridge: OpenWranglerBridge = {
      ...bridge,
      request: async (request, options) => {
        if (request.kind !== "openSession" || initialOpenComplete) return bridge.request(request, options);
        if (
          request.source.kind !== "file" ||
          request.source.path !== selectedSource.path ||
          request.source.uri !== selectedSource.uri ||
          request.source.importOptions?.duckdbSchema !== selectedSource.importOptions?.duckdbSchema ||
          request.source.importOptions?.duckdbTable !== selectedSource.importOptions?.duckdbTable ||
          request.source.importOptions?.duckdbJoinSchema !== selectedSource.importOptions?.duckdbJoinSchema ||
          request.source.importOptions?.duckdbJoinTable !== selectedSource.importOptions?.duckdbJoinTable ||
          !(await current())
        )
          return {
            kind: "error",
            code: "duckdb_selection_changed",
            recoverable: true,
            message: "The database file or Python runtime changed. Choose the database again."
          };
        const response = await bridge.request(request, {
          ...options,
          requiredSourceProtection: protection,
          cancellation: {
            get isCancellationRequested() {
              return !discovered.isCurrent() || Boolean(options?.cancellation?.isCancellationRequested);
            },
            onCancellationRequested: (listener) =>
              options?.cancellation?.onCancellationRequested(listener) ?? { dispose: () => undefined }
          }
        });
        if (response.kind === "sessionOpened") initialOpenComplete = true;
        return response;
      }
    };
    OpenWranglerPanel.create(context, scopedBridge, selectedSource, "duckdb", "duckdb", "viewing");
  };

  const openDuckDBTableAtPath = async (
    selected: vscode.Uri,
    preset?: {
      readonly schema: string;
      readonly name: string;
      readonly join?: { readonly schema: string; readonly name: string };
    }
  ): Promise<void> => {
    const attempt = new vscode.CancellationTokenSource();
    databaseOpens.add(attempt);
    try {
      await openDuckDBTableFlow(selected, preset, attempt);
    } finally {
      databaseOpens.delete(attempt);
      attempt.dispose();
    }
  };

  const openSQLiteTableFlow = async (
    selected: vscode.Uri,
    preset: { readonly schema: string; readonly name: string; readonly kind?: "table" | "view" } | undefined,
    attempt: vscode.CancellationTokenSource
  ): Promise<void> => {
    const token = attempt.token;
    if (disposed || token.isCancellationRequested) return;
    if (selected.scheme !== "file") {
      await vscode.window.showWarningMessage("Choose a local SQLite database file.");
      return;
    }
    if (!(await validateRegularFileTarget(selected, token))) return;
    const baseSource = fileSource(selected);
    const discovered = await runDatabaseProgress("Reading SQLite tables", attempt, async (runToken) =>
      disposed
        ? undefined
        : bridge.discoverDatabaseObjects?.(baseSource, { includeRowCounts: false, cancellation: runToken })
    );
    if (disposed || token.isCancellationRequested || !discovered) return;
    if ("kind" in discovered) {
      await vscode.window.showErrorMessage(discovered.message);
      return;
    }
    const current = (): boolean => !disposed && !token.isCancellationRequested && discovered.isCurrent();
    if (!current()) {
      await vscode.window.showWarningMessage("The database file or Python runtime changed. Choose the database again.");
      return;
    }
    if (discovered.objects.length === 0) {
      await vscode.window.showInformationMessage("This SQLite database has no user tables or views.");
      return;
    }
    let chosen: (typeof discovered.objects)[number] | undefined;
    if (preset) {
      chosen = discovered.objects.find(
        (object) =>
          object.schema === preset.schema &&
          object.name === preset.name &&
          (preset.kind === undefined || object.kind === preset.kind)
      );
      if (!chosen) {
        await vscode.window.showWarningMessage(
          "The selected SQLite table or view is no longer available. Refresh the database explorer and try again."
        );
        return;
      }
    } else {
      const choice = await vscode.window.showQuickPick(
        discovered.objects.map((object) => ({
          label: formatQuickPickName(object.name),
          description: `${object.kind === "view" ? "View" : "Table"} · Schema: ${formatQuickPickName(object.schema)}`,
          object
        })),
        {
          title: "Open SQLite Table",
          placeHolder: "Search shown names (JSON escapes). SQLite tables open read-only.",
          matchOnDescription: true
        },
        token
      );
      if (!choice || disposed || token.isCancellationRequested) return;
      chosen = choice.object;
    }
    if (!current()) {
      await vscode.window.showWarningMessage("The database file or Python runtime changed. Choose the database again.");
      return;
    }
    void rememberExplorerDatabase(context.workspaceState, selected.fsPath).catch(() => undefined);
    const selectedSource: SessionSource = {
      ...baseSource,
      importOptions: { sqliteTable: chosen.name }
    };
    await openSource(selectedSource, databasePreferenceWithR(), () => current());
  };

  const openSQLiteTableAtPath = async (
    selected: vscode.Uri,
    preset?: { readonly schema: string; readonly name: string; readonly kind?: "table" | "view" }
  ): Promise<void> => {
    const attempt = new vscode.CancellationTokenSource();
    databaseOpens.add(attempt);
    try {
      await openSQLiteTableFlow(selected, preset, attempt);
    } finally {
      databaseOpens.delete(attempt);
      attempt.dispose();
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openDataset", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a dataset folder.");
        return;
      }
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: "Parquet files",
            description: "All .parquet files under the folder, including Hive partition columns",
            glob: "**/*.parquet"
          },
          { label: "CSV files", description: "All .csv files under the folder", glob: "**/*.csv" },
          { label: "TSV files", description: "All .tsv files under the folder", glob: "**/*.tsv" },
          {
            label: "Custom glob pattern…",
            description: "Enter a relative glob for this folder",
            custom: true,
            glob: ""
          }
        ],
        {
          title: "Open Dataset Folder",
          placeHolder: "Choose the dataset file format",
          ignoreFocusOut: true
        }
      );
      if (!choice) return;
      const folders = await vscode.window.showOpenDialog({
        title: "Open Dataset Folder",
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Open Dataset Folder"
      });
      const folder = folders?.[0];
      if (!folder || !(await validateDatasetFolder(folder))) return;
      const glob = choice.custom ? await promptCustomRelativeGlob() : choice.glob;
      if (!glob) return;
      await openDatasetSource(folder, glob);
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openDatasetGlob", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a dataset glob.");
        return;
      }
      const workspaceDirectory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const pattern = await vscode.window.showInputBox({
        title: "Open Dataset by Glob",
        prompt:
          "Enter a workspace-relative glob or an absolute folder path with a glob, such as **/*.parquet or /data/sales/year=*/month=*/*.parquet.",
        value: "**/*.parquet",
        ignoreFocusOut: true,
        validateInput: (candidate) =>
          splitDatasetGlobPattern(candidate, workspaceDirectory)
            ? undefined
            : "Enter a .parquet, .csv, or .tsv glob under a folder, without .. segments or backslashes."
      });
      if (pattern === undefined) return;
      const split = splitDatasetGlobPattern(pattern, workspaceDirectory);
      if (!split) {
        await vscode.window.showWarningMessage(
          "Enter a relative .parquet, .csv, or .tsv glob under a folder, such as year=*/month=*/*.parquet."
        );
        return;
      }
      await openDatasetSource(vscode.Uri.file(split.base), split.glob);
    })
  );

  const resolveDatabaseResource = (candidate: unknown): vscode.Uri | undefined =>
    candidate instanceof vscode.Uri ||
    (typeof candidate === "object" &&
      candidate !== null &&
      "fsPath" in candidate &&
      typeof (candidate as { fsPath?: unknown }).fsPath === "string")
      ? (candidate as vscode.Uri)
      : undefined;

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openDuckDBTable", async (resource?: unknown) => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a DuckDB database.");
        return;
      }
      let selected = resolveDatabaseResource(resource);
      if (!selected) {
        const files = await vscode.window.showOpenDialog({
          title: "Open DuckDB Table",
          canSelectMany: false,
          canSelectFolders: false,
          canSelectFiles: true
        });
        selected = files?.[0];
      }
      if (!selected || disposed) return;
      await openDuckDBTableAtPath(selected);
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openSQLiteTable", async (resource?: unknown) => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a SQLite database.");
        return;
      }
      let selected = resolveDatabaseResource(resource);
      if (!selected) {
        const files = await vscode.window.showOpenDialog({
          title: "Open SQLite Table",
          canSelectMany: false,
          canSelectFolders: false,
          canSelectFiles: true,
          filters: { "SQLite databases": ["sqlite", "db"] }
        });
        selected = files?.[0];
      }
      if (!selected || disposed) return;
      await openSQLiteTableAtPath(selected);
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "openWrangler.openDatabaseTable",
      async (databasePath?: unknown, schema?: unknown, tableName?: unknown, kind?: unknown): Promise<void> => {
        if (!vscode.workspace.isTrusted) {
          await vscode.window.showInformationMessage("Trust this workspace before opening a database table.");
          return;
        }
        if (
          typeof databasePath !== "string" ||
          !path.isAbsolute(databasePath) ||
          databasePath.length > 4_096 ||
          databasePath.includes("\0") ||
          typeof schema !== "string" ||
          typeof tableName !== "string" ||
          (kind !== undefined && kind !== "table" && kind !== "view")
        ) {
          await vscode.window.showWarningMessage("Select a database table from the Database Explorer.");
          return;
        }
        const uri = vscode.Uri.file(databasePath);
        const extension = path.extname(databasePath).toLowerCase();
        if (extension === ".duckdb" || extension === ".ddb") {
          await openDuckDBTableAtPath(uri, { schema, name: tableName });
        } else if (extension === ".sqlite" || extension === ".db") {
          await openSQLiteTableAtPath(uri, { schema, name: tableName, kind });
        } else {
          await vscode.window.showWarningMessage("Choose a local DuckDB or SQLite database file.");
        }
      }
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.joinDatabaseTable", async (node?: unknown) => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before joining database tables.");
        return;
      }
      const selected = explorerDatabaseObjectTarget(node);
      const extension = selected ? path.extname(selected.path).toLowerCase() : "";
      if (!selected || (extension !== ".duckdb" && extension !== ".ddb")) {
        await vscode.window.showWarningMessage(
          "Join database tables from a DuckDB table or view in the Database Explorer."
        );
        return;
      }
      const attempt = new vscode.CancellationTokenSource();
      databaseOpens.add(attempt);
      try {
        const token = attempt.token;
        const uri = vscode.Uri.file(selected.path);
        if (!(await validateRegularFileTarget(uri, token))) return;
        const source = fileSource(uri);
        const discovered = await runDatabaseProgress("Reading DuckDB tables", attempt, async (runToken) =>
          disposed
            ? undefined
            : bridge.discoverDatabaseObjects?.(source, {
                includeRowCounts: false,
                cancellation: runToken
              })
        );
        if (disposed || token.isCancellationRequested || !discovered) return;
        if ("kind" in discovered) {
          await vscode.window.showErrorMessage(discovered.message);
          return;
        }
        const candidates = discovered.objects.filter(
          (object) => object.schema !== selected.schema || object.name !== selected.name
        );
        if (!discovered.isCurrent()) {
          await vscode.window.showWarningMessage("The database file or Python runtime changed. Try again.");
          return;
        }
        if (candidates.length === 0) {
          await vscode.window.showInformationMessage("This DuckDB database has no other tables or views to join.");
          return;
        }
        const choice = await vscode.window.showQuickPick(
          candidates.map((object) => ({
            label: formatQuickPickName(object.name),
            description: `${object.kind === "view" ? "View" : "Table"} · Schema: ${formatQuickPickName(object.schema)}`,
            detail: `Join ${selected.schema}.${selected.name} with ${object.schema}.${object.name} on matching column names.`,
            object
          })),
          {
            title: "Join DuckDB Table",
            placeHolder: `Choose a table to join with ${selected.name} on matching column names`,
            matchOnDescription: true
          },
          token
        );
        if (!choice || disposed || token.isCancellationRequested) return;
        await openDuckDBTableAtPath(uri, {
          schema: selected.schema,
          name: selected.name,
          join: { schema: choice.object.schema, name: choice.object.name }
        });
      } finally {
        databaseOpens.delete(attempt);
        attempt.dispose();
      }
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openRemoteSource", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a remote data source.");
        return;
      }
      if (getSetting<unknown>("allowRemoteSources", false) !== true) {
        await vscode.window.showWarningMessage(
          "Enable Open Wrangler: Allow Remote Sources in Settings before opening a remote URL."
        );
        return;
      }
      const value = await vscode.window.showInputBox({
        title: "Open Remote Data Source",
        prompt:
          "Enter a read-only https://, s3://, or gs:// Parquet, CSV, or TSV URL. Credentials are never saved or logged.",
        placeHolder: "https://example.com/data.parquet",
        ignoreFocusOut: true,
        validateInput: (candidate) => {
          const checked = validateRemoteSourceInput(candidate);
          return checked.ok ? undefined : checked.reason;
        }
      });
      if (value === undefined || disposed) return;
      const checked = validateRemoteSourceInput(value);
      if (!checked.ok) {
        await vscode.window.showWarningMessage(checked.reason);
        return;
      }
      const source: SessionSource = {
        kind: "file",
        label: remoteSourceLabel(checked.format),
        path: checked.url,
        importOptions: {
          remoteFormat: checked.format,
          remoteTimeoutMs: DEFAULT_REMOTE_TIMEOUT_MS
        }
      };
      await openSource(source, databasePreferencePython());
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openLakehouse", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a lakehouse table.");
        return;
      }
      const formatChoice = await vscode.window.showQuickPick(
        [
          {
            label: "Delta Lake",
            description: "Local table directory containing a _delta_log directory",
            format: "delta" as const
          },
          {
            label: "Apache Iceberg",
            description: "Local table directory containing a metadata directory",
            format: "iceberg" as const
          }
        ],
        {
          title: "Open Lakehouse Table",
          placeHolder: "Choose the local lakehouse format",
          ignoreFocusOut: true
        }
      );
      if (!formatChoice || disposed) return;
      const folders = await vscode.window.showOpenDialog({
        title: `Open ${formatChoice.label} Table Folder`,
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Open Table Folder"
      });
      const folder = folders?.[0];
      if (!folder || disposed) return;
      if (folder.scheme !== "file") {
        await vscode.window.showWarningMessage("Choose a local lakehouse table folder.");
        return;
      }
      try {
        const stat = await vscode.workspace.fs.stat(folder);
        if ((stat.type & vscode.FileType.Directory) === 0) {
          await vscode.window.showWarningMessage("Choose a lakehouse table folder, not a data file.");
          return;
        }
      } catch {
        await vscode.window.showErrorMessage(`Open Wrangler could not access ${folder.toString()}.`);
        return;
      }
      const source: SessionSource = {
        kind: "file",
        label: path.basename(folder.fsPath),
        path: folder.fsPath,
        uri: folder.toString(),
        importOptions: { lakehouse: formatChoice.format }
      };
      await openSource(source, databasePreferencePython());
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openFileWithPlan", async () => {
      const captured = bridge.captureActiveFilePlan?.((request, cancellation) =>
        disposed ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation)
      );
      if (!captured) {
        await vscode.window.showInformationMessage(
          "Open a file with a confirmed cleaning plan before using it on another file."
        );
        return;
      }
      if ("kind" in captured) {
        await vscode.window.showInformationMessage(captured.message);
        return;
      }
      const enabledFileTypes = getEnabledFileTypes();
      if (enabledFileTypes.length === 0) {
        await vscode.window.showWarningMessage("Enable at least one Open Wrangler file type in Settings.");
        return;
      }
      const files = await vscode.window.showOpenDialog({
        title: "Open Another File with This Plan",
        canSelectMany: false,
        filters: { "Data files": enabledFileTypes }
      });
      const selected = files?.[0];
      if (!selected || disposed || !captured.isCurrent() || !(await validateFileTarget(selected))) return;
      const source = fileSource(selected, captured.importOptions);
      let targetBridge: OpenWranglerBridge | undefined;
      let handedOff = false;
      try {
        if (disposed || !captured.isCurrent()) return;
        if (captured.backend === "r") {
          if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
          targetBridge = await createRBridge(source, captured.createBridge);
        } else targetBridge = captured.createBridge();
        if (disposed || !captured.isCurrent()) return;
        OpenWranglerPanel.create(
          context,
          targetBridge,
          source,
          captured.backend,
          captured.backend,
          "editing",
          captured.rLibrary
        );
        handedOff = true;
      } catch (error) {
        if (!disposed) await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      } finally {
        if (!handedOff && captured.backend === "r") targetBridge?.onIdle?.();
      }
    })
  );

  const applyRecipePlan = async (
    recipe: RecipePlan,
    options: import("../recipes/productionPipelineCommands").ApplyPlanOptions = {}
  ): Promise<boolean> => {
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showWarningMessage("Trust this workspace before applying a saved recipe.");
      return false;
    }
    const title = options.title ?? "Apply Recipe";
    const preferredSource = options.preferredSourceUri
      ? await resolvePreferredRecipeSource(options.preferredSourceUri)
      : undefined;
    if (preferredSource) {
      const own = recipeOwnEngine(recipe);
      if (!recipeSupportsEngine(recipe, own)) {
        await vscode.window.showInformationMessage("This recipe is not valid for its recorded engine.");
        return false;
      }
      const matched = await OpenWranglerPanel.applyRecipeToMatchingSourceFile?.(
        preferredSource.toString(),
        recipe,
        own,
        (request, cancellation) =>
          disposed ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation)
      );
      if (disposed) return false;
      if (matched?.matched) {
        if (!matched.failure) return true;
        if (matched.failure.code === "file_plan_mapping_declined") return false;
        if (matched.failure.code === "workspace_untrusted")
          await vscode.window.showWarningMessage(matched.failure.message);
        else await vscode.window.showErrorMessage(matched.failure.message);
        return false;
      }
    }
    if (!preferredSource && !options.preferredSourceUri) {
      const active = OpenWranglerPanel.activeRecipeTarget?.();
      if (active) {
        const targetChoice = await vscode.window.showQuickPick(
          [
            {
              target: "active" as const,
              label: "Apply to Active File",
              description: `${active.sourceLabel} · ${engineLabel(active.engine.backend, active.engine.rLibrary)}`
            },
            {
              target: "file" as const,
              label: "Choose Another File…",
              description: "Open another file with this recipe"
            }
          ],
          {
            title,
            placeHolder: "Choose where to apply the recipe",
            ignoreFocusOut: true
          }
        );
        if (!targetChoice || disposed) return false;
        if (targetChoice.target === "active") {
          const engineChoice = await chooseRecipeTargetEngine(recipe, active.engine, "current");
          if (disposed) return false;
          if (engineChoice.kind === "cancelled") return false;
          if (engineChoice.kind === "error") {
            await vscode.window.showInformationMessage(engineChoice.message);
            return false;
          }
          const applyToActive = OpenWranglerPanel.applyRecipeToActiveFile;
          if (!applyToActive) {
            await vscode.window.showErrorMessage(
              "Applying saved recipes to the active file is unavailable in this extension host."
            );
            return false;
          }
          const failure = await applyToActive.call(
            OpenWranglerPanel,
            recipe,
            engineChoice.engine,
            (request, cancellation) =>
              disposed ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation)
          );
          if (disposed) return false;
          if (!failure) return true;
          if (failure.code === "file_plan_mapping_declined") return false;
          if (failure.code === "workspace_untrusted") await vscode.window.showWarningMessage(failure.message);
          else await vscode.window.showErrorMessage(failure.message);
          return false;
        }
      }
    }
    const enabledFileTypes = getEnabledFileTypes();
    if (enabledFileTypes.length === 0) {
      await vscode.window.showWarningMessage("Enable at least one Open Wrangler file type in Settings.");
      return false;
    }
    let selected = preferredSource;
    if (!selected) {
      const files = await vscode.window.showOpenDialog({
        title,
        canSelectMany: false,
        filters: { "Data files": enabledFileTypes }
      });
      selected = files?.[0];
    }
    if (!selected || disposed || !vscode.workspace.isTrusted) return false;
    if (!(await validateFileTarget(selected))) return false;
    const importOptions = await detectImportOptions(selected);
    if (disposed || !vscode.workspace.isTrusted) return false;
    let engineChoice: RecipeEngineChoice;
    if (preferredSource) {
      const own = recipeOwnEngine(recipe);
      engineChoice = recipeSupportsEngine(recipe, own)
        ? { kind: "engine", engine: own }
        : {
            kind: "error",
            message: "This recipe is not valid for its recorded engine."
          };
    } else {
      const configured = getConfiguredBackend();
      const preferred: FileEngine | undefined =
        configured === "auto"
          ? undefined
          : configured === "r"
            ? { backend: "r", rLibrary: configuredRLibrary(selected) }
            : { backend: configured };
      engineChoice = await chooseRecipeTargetEngine(recipe, preferred, "configured");
      if (disposed) return false;
    }
    if (engineChoice.kind === "cancelled") return false;
    if (engineChoice.kind === "error") {
      await vscode.window.showInformationMessage(engineChoice.message);
      return false;
    }
    const source = fileSource(selected, importOptions);
    let targetBridge: OpenWranglerBridge | undefined;
    let captured: FilePlanOpenContext | undefined;
    let handedOff = false;
    try {
      const createRecipePlan = bridge.createRecipePlan;
      if (!createRecipePlan) {
        await vscode.window.showErrorMessage("Applying saved recipes is unavailable in this extension host.");
        return false;
      }
      const candidate = createRecipePlan.call(
        bridge,
        recipe,
        source,
        (request, cancellation) =>
          disposed ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation),
        engineChoice.engine
      );
      if ("kind" in candidate) {
        await vscode.window.showInformationMessage(candidate.message);
        return false;
      }
      captured = candidate;
      if (disposed || !captured.isCurrent() || !vscode.workspace.isTrusted) return false;
      if (captured.backend === "r") {
        if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
        targetBridge = await createRBridge(source, captured.createBridge);
      } else targetBridge = captured.createBridge();
      if (disposed || !captured.isCurrent() || !vscode.workspace.isTrusted) return false;
      OpenWranglerPanel.create(
        context,
        targetBridge,
        source,
        captured.backend,
        captured.backend,
        "editing",
        captured.rLibrary
      );
      handedOff = true;
      return true;
    } catch (error) {
      if (!disposed) await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      if (!handedOff && captured?.backend === "r") targetBridge?.onIdle?.();
    }
  };

  const applySelectedRecipe = async (recipe: SavedRecipe): Promise<void> => {
    await applyRecipePlan(recipe);
  };

  const resolvePreferredRecipeSource = async (sourceUri: string): Promise<vscode.Uri | undefined> => {
    try {
      const uri = vscode.Uri.parse(sourceUri, true);
      if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") return undefined;
      const extension = fileType(uri);
      if (!supportedFileTypes.has(extension) || !getEnabledFileTypes().includes(extension)) return undefined;
      const stat = await vscode.workspace.fs.stat(uri);
      if ((stat.type & vscode.FileType.File) === 0 || (stat.type & vscode.FileType.Directory) !== 0) {
        return undefined;
      }
      return uri;
    } catch {
      return undefined;
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.saveRecipe", async () => {
      if (disposed) return;
      const captured = bridge.captureActiveRecipe?.();
      if (!captured) {
        await vscode.window.showInformationMessage("Saving recipes is unavailable in this extension host.");
        return;
      }
      if ("kind" in captured) {
        await vscode.window.showInformationMessage(captured.message);
        return;
      }
      let suggestedName: string | undefined;
      for (;;) {
        const name = await vscode.window.showInputBox({
          title: "Save Plan as Recipe",
          prompt: "Name this cleaning recipe",
          placeHolder: "Orders cleanup",
          ...(suggestedName === undefined ? {} : { value: suggestedName }),
          ignoreFocusOut: true,
          validateInput: (value) => {
            const trimmed = value.trim();
            if (!trimmed) return "Enter a recipe name.";
            if (Array.from(trimmed).length > MAX_RECIPE_NAME_CHARACTERS)
              return `Recipe names can have at most ${MAX_RECIPE_NAME_CHARACTERS} characters.`;
            return undefined;
          }
        });
        if (name === undefined || disposed) return;
        const trimmed = name.trim();
        const existing = loadSavedRecipes(context.workspaceState).find((stored) => stored.name === trimmed);
        if (!existing) {
          const recipe = createSavedRecipe(captured, {
            id: randomUUID(),
            name: trimmed,
            savedAt: new Date().toISOString()
          });
          if (!recipe) {
            await vscode.window.showWarningMessage(
              `Enter a recipe name with at most ${MAX_RECIPE_NAME_CHARACTERS} characters.`
            );
            return;
          }
          const result = await saveStoredRecipe(context.workspaceState, recipe);
          if (disposed) return;
          if (result.kind === "failed") {
            await vscode.window.showWarningMessage(result.message);
            return;
          }
          await vscode.window.showInformationMessage(`Saved recipe “${result.recipe.name}”.`);
          return;
        }
        const decision = await vscode.window.showWarningMessage(
          `A saved recipe named “${existing.name}” already exists.`,
          { modal: true, detail: "Update the saved recipe with this plan, or choose another name." },
          "Update Recipe",
          "Choose Another Name"
        );
        if (decision === undefined || disposed) return;
        if (decision === "Choose Another Name") {
          suggestedName = existing.name;
          continue;
        }
        const recipe = createSavedRecipe(captured, {
          id: existing.id,
          name: existing.name,
          savedAt: new Date().toISOString()
        });
        if (!recipe) {
          await vscode.window.showWarningMessage(
            `Enter a recipe name with at most ${MAX_RECIPE_NAME_CHARACTERS} characters.`
          );
          return;
        }
        const result = await saveStoredRecipe(context.workspaceState, recipe);
        if (disposed) return;
        if (result.kind === "failed") {
          await vscode.window.showWarningMessage(result.message);
          return;
        }
        await vscode.window.showInformationMessage(`Updated recipe “${result.recipe.name}”.`);
        return;
      }
    }),
    vscode.commands.registerCommand("openWrangler.applyRecipe", async () => {
      if (disposed) return;
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showWarningMessage("Trust this workspace before applying a saved recipe.");
        return;
      }
      const recipes = loadSavedRecipes(context.workspaceState);
      if (recipes.length === 0) {
        await vscode.window.showInformationMessage("Save a cleaning plan as a recipe before applying one.");
        return;
      }
      const selected = await vscode.window.showQuickPick(recipeQuickPickItems(recipes), {
        title: "Apply Recipe",
        placeHolder: "Choose a saved cleaning recipe",
        ignoreFocusOut: true
      });
      if (!selected || disposed) return;
      await applySelectedRecipe(selected.recipe);
    }),
    vscode.commands.registerCommand("openWrangler.renameRecipe", async () => {
      if (disposed) return;
      const recipes = loadSavedRecipes(context.workspaceState);
      if (recipes.length === 0) {
        await vscode.window.showInformationMessage("No saved recipes to rename.");
        return;
      }
      const selected = await vscode.window.showQuickPick(recipeQuickPickItems(recipes), {
        title: "Rename Recipe",
        placeHolder: "Choose a saved recipe to rename",
        ignoreFocusOut: true
      });
      if (!selected || disposed) return;
      const name = await vscode.window.showInputBox({
        title: "Rename Recipe",
        prompt: `Rename “${selected.recipe.name}”`,
        value: selected.recipe.name,
        ignoreFocusOut: true,
        validateInput: (value) => {
          const trimmed = value.trim();
          if (!trimmed) return "Enter a recipe name.";
          if (Array.from(trimmed).length > MAX_RECIPE_NAME_CHARACTERS)
            return `Recipe names can have at most ${MAX_RECIPE_NAME_CHARACTERS} characters.`;
          if (
            trimmed !== selected.recipe.name &&
            loadSavedRecipes(context.workspaceState).some(
              (stored) => stored.id !== selected.recipe.id && stored.name === trimmed
            )
          )
            return `A saved recipe named “${trimmed}” already exists. Choose another name.`;
          return undefined;
        }
      });
      if (name === undefined || disposed) return;
      const trimmed = name.trim();
      if (trimmed === selected.recipe.name) return;
      const renamed = decodeSavedRecipe({ ...selected.recipe, name: trimmed });
      if (!renamed) {
        await vscode.window.showWarningMessage(
          `Enter a recipe name with at most ${MAX_RECIPE_NAME_CHARACTERS} characters.`
        );
        return;
      }
      const result = await saveStoredRecipe(context.workspaceState, renamed);
      if (disposed) return;
      if (result.kind === "failed") {
        await vscode.window.showWarningMessage(result.message);
        return;
      }
      await vscode.window.showInformationMessage(`Renamed recipe to “${result.recipe.name}”.`);
    }),
    vscode.commands.registerCommand("openWrangler.deleteRecipe", async () => {
      if (disposed) return;
      const recipes = loadSavedRecipes(context.workspaceState);
      if (recipes.length === 0) {
        await vscode.window.showInformationMessage("No saved recipes to delete.");
        return;
      }
      const selected = await vscode.window.showQuickPick(recipeQuickPickItems(recipes), {
        title: "Delete Recipe",
        placeHolder: "Choose a saved recipe to delete",
        ignoreFocusOut: true
      });
      if (!selected || disposed) return;
      const answer = await vscode.window.showWarningMessage(
        `Delete saved recipe “${selected.recipe.name}”?`,
        { modal: true },
        "Delete Recipe"
      );
      if (answer !== "Delete Recipe" || disposed) return;
      const result = await deleteStoredRecipe(context.workspaceState, selected.recipe.id);
      if (disposed) return;
      if (result.kind === "failed") {
        await vscode.window.showWarningMessage(result.message);
        return;
      }
      if (result.kind === "missing") {
        await vscode.window.showInformationMessage("That recipe is no longer saved.");
        return;
      }
      await vscode.window.showInformationMessage(`Deleted recipe “${result.recipe.name}”.`);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.changeImportOptions", async () => {
      if (await OpenWranglerPanel.changeActiveImportOptions()) return;
      await vscode.window.showInformationMessage(
        "Open a CSV, TSV, XLSX, or XLS session in Open Wrangler before changing import options."
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openFile", async (resource?: unknown) => {
      const target = resolveFileTarget(resource);
      if (!target) {
        await vscode.commands.executeCommand("openWrangler.openPath");
        return;
      }
      const library = configuredRLibrary(target);
      if (!(await validateFileTarget(target))) return;
      const extension = fileType(target);
      if (extension === "sqlite" || extension === "db") {
        await openSQLiteTableAtPath(target);
        return;
      }

      const configuredBackend = getConfiguredBackend();
      await openSource(fileSource(target, await detectImportOptions(target)), configuredBackend, undefined, library);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openPath", async () => {
      const enabledFileTypes = getEnabledFileTypes();
      if (enabledFileTypes.length === 0) {
        await vscode.window.showWarningMessage("Enable at least one Open Wrangler file type in Settings.");
        return;
      }
      const files = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: {
          "Data files": enabledFileTypes
        }
      });
      const selected = files?.[0];
      if (!selected) {
        return;
      }
      const library = configuredRLibrary(selected);
      if (!(await validateFileTarget(selected))) return;
      const extension = fileType(selected);
      if (extension === "sqlite" || extension === "db") {
        await openSQLiteTableAtPath(selected);
        return;
      }

      const configuredBackend = getConfiguredBackend();
      await openSource(
        fileSource(selected, await detectImportOptions(selected)),
        configuredBackend,
        undefined,
        library
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openTableFromClipboard", async () => {
      if (disposed) return;
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening a table from the clipboard.");
        return;
      }
      let clipboardText: string;
      try {
        clipboardText = await vscode.env.clipboard.readText();
      } catch {
        if (!disposed) await vscode.window.showErrorMessage("Open Wrangler could not read the clipboard.");
        return;
      }
      if (disposed) return;
      const parsed = parseClipboardTable(clipboardText);
      if (!parsed.ok) {
        await vscode.window.showWarningMessage(parsed.reason);
        return;
      }
      let scratch: Awaited<ReturnType<typeof createClipboardScratchTable>>;
      try {
        scratch = await createClipboardScratchTable(context, parsed.table.rows);
      } catch (error) {
        if (!disposed) {
          await vscode.window.showErrorMessage(
            `Open Wrangler could not create a temporary clipboard table: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        return;
      }
      if (disposed) {
        await scratch.cleanup();
        return;
      }
      const cleanup = (): Promise<void> => {
        scratchCleanups.delete(cleanup);
        return scratch.cleanup();
      };
      scratchCleanups.add(cleanup);
      const library = configuredRLibrary(vscode.Uri.file(scratch.source.path ?? scratch.filePath));
      await openSource(scratch.source, getConfiguredBackend(), () => !disposed, library, {
        onPanelDispose: cleanup,
        cleanup
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openSampleDataset", async () => {
      if (disposed) return;
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showInformationMessage("Trust this workspace before opening the sample dataset.");
        return;
      }
      let scratch: Awaited<ReturnType<typeof createSampleDatasetScratch>>;
      try {
        scratch = await createSampleDatasetScratch(context);
      } catch (error) {
        if (!disposed) {
          await vscode.window.showErrorMessage(
            `Open Wrangler could not create the sample dataset: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        return;
      }
      if (disposed) {
        await scratch.cleanup();
        return;
      }
      const cleanup = (): Promise<void> => {
        scratchCleanups.delete(cleanup);
        return scratch.cleanup();
      };
      scratchCleanups.add(cleanup);
      const library = configuredRLibrary(vscode.Uri.file(scratch.source.path ?? scratch.filePath));
      await openSource(scratch.source, getConfiguredBackend(), () => !disposed, library, {
        onPanelDispose: cleanup,
        cleanup
      });
    })
  );
  return { applyRecipePlan };
};

const recipeQuickPickItems = (recipes: readonly SavedRecipe[]) =>
  [...recipes].reverse().map((recipe) => ({
    label: formatQuickPickName(recipe.name),
    description: recipeStepSummary(recipe),
    recipe
  }));

type RecipeEngineChoice =
  | { readonly kind: "engine"; readonly engine: FileEngine }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly message: string };

async function chooseRecipeTargetEngine(
  recipe: RecipePlan,
  preferred: FileEngine | undefined,
  preferredKind: "current" | "configured"
): Promise<RecipeEngineChoice> {
  const own = recipeOwnEngine(recipe);
  if (!recipeSupportsEngine(recipe, own))
    return {
      kind: "error",
      message: "This saved recipe is not valid for its recorded engine. Delete it and save the plan again."
    };
  if (preferred && recipeSupportsEngine(recipe, preferred)) {
    if (preferred.backend !== "r" && own.backend !== "r" && preferred.backend !== own.backend) {
      const label = preferredKind === "current" ? "current" : "configured";
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: `Use ${label} engine (${engineLabel(preferred.backend, preferred.rLibrary)})`,
            description:
              preferredKind === "current"
                ? "Keep the active file's current engine"
                : "Use the default dataframe engine from Settings",
            engine: preferred
          },
          {
            label: `Use recipe engine (${engineLabel(own.backend, own.rLibrary)})`,
            description: "Switch to the engine that saved the recipe",
            engine: own
          }
        ],
        {
          title: "Apply Recipe",
          placeHolder: "Choose the dataframe engine for the recipe",
          ignoreFocusOut: true
        }
      );
      if (!choice) return { kind: "cancelled" };
      return { kind: "engine", engine: choice.engine };
    }
    return { kind: "engine", engine: preferred };
  }
  return { kind: "engine", engine: own };
}

const fileSource = (uri: vscode.Uri, importOptions?: SessionSource["importOptions"]): SessionSource => ({
  kind: "file",
  label: path.basename(uri.fsPath),
  path: uri.fsPath,
  uri: uri.toString(),
  ...(importOptions ? { importOptions } : {})
});

const fileDataBackends = new Set<FileDataBackend>(["polars", "duckdb", "pandas", "r"]);

const getConfiguredBackend = (): FileDataBackend | "auto" => {
  const configured = getSetting<unknown>("defaultBackend", "auto");
  return configured === "auto" ||
    (typeof configured === "string" && fileDataBackends.has(configured as FileDataBackend))
    ? (configured as FileDataBackend | "auto")
    : "auto";
};

const backendPin = (configured: FileDataBackend | "auto"): FileDataBackend | undefined =>
  configured === "auto" ? undefined : configured;

const allFileTypes = [
  "csv",
  "tsv",
  "parquet",
  "jsonl",
  "xlsx",
  "xls",
  "arrow",
  "feather",
  "rds",
  "rda",
  "rdata",
  "sav",
  "dta",
  "sas7bdat",
  "sqlite",
  "db"
] as const;
const configurableFileTypes = new Set<string>(allFileTypes);
const supportedFileTypes = new Set<string>([...allFileTypes, "ndjson"]);
const supportedSchemes = new Set(["file", "vscode-remote"]);

const unsupportedLocationHtml = (uri: vscode.Uri): string =>
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline';\">" +
  "<style>body{margin:0;padding:16px 20px;color:var(--vscode-foreground);font-family:var(--vscode-font-family);" +
  "font-size:var(--vscode-font-size);line-height:1.5}</style></head><body><main><p>" +
  "Open Wrangler opens local files and files in VS Code remote workspaces. " +
  `This copy of ${escapeHtml(path.posix.basename(uri.path))} comes from another source, such as a version from Git, ` +
  "so Open Wrangler can't show it.</p></main></body></html>";

const getEnabledFileTypes = (): string[] => {
  const configured = getSetting<unknown>("enabledFileTypes", [...allFileTypes]);
  const enabledFileTypes: readonly string[] = Array.isArray(configured)
    ? configured.filter(
        (extension): extension is string => typeof extension === "string" && configurableFileTypes.has(extension)
      )
    : allFileTypes;
  return enabledFileTypes.flatMap((extension) => (extension === "jsonl" ? ["jsonl", "ndjson"] : [extension]));
};

const fileType = (uri: vscode.Uri): string => path.extname(uri.fsPath).slice(1).toLowerCase();

const resolveFileTarget = (resource: unknown): vscode.Uri | undefined => {
  if (resource instanceof vscode.Uri) return resource;

  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText) return input.uri;
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
  if (input instanceof vscode.TabInputCustom && !CUSTOM_EDITOR_IDS.includes(input.viewType)) return input.uri;
  return vscode.window.activeTextEditor?.document.uri;
};

const validateFileTarget = async (
  uri: vscode.Uri,
  requireEnabledType = true,
  cancellation?: vscode.CancellationToken
): Promise<boolean> => {
  if (uri.scheme === "untitled") {
    await vscode.window.showWarningMessage("Save this data file before opening it in Open Wrangler.");
    return false;
  }
  if (!supportedSchemes.has(uri.scheme)) {
    await vscode.window.showWarningMessage(
      "Open Wrangler can open local files and files in VS Code remote workspaces."
    );
    return false;
  }

  const extension = fileType(uri);
  if (!supportedFileTypes.has(extension)) {
    await vscode.window.showWarningMessage(
      "Open Wrangler supports CSV, TSV, Parquet, JSONL/NDJSON, Excel, Arrow IPC/Feather, RDS/RData, SPSS/Stata/SAS, and SQLite files."
    );
    return false;
  }
  if (requireEnabledType && !getEnabledFileTypes().includes(extension)) {
    await vscode.window.showWarningMessage(`.${extension} is disabled in Open Wrangler settings.`);
    return false;
  }

  return validateRegularFileTarget(uri, cancellation);
};

const validateRegularFileTarget = async (
  uri: vscode.Uri,
  cancellation?: vscode.CancellationToken
): Promise<boolean> => {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (cancellation?.isCancellationRequested) return false;
    if ((stat.type & vscode.FileType.Directory) !== 0) {
      await vscode.window.showWarningMessage("Choose a data file, not a folder.");
      return false;
    }
    if ((stat.type & vscode.FileType.File) === 0) {
      await vscode.window.showWarningMessage("Choose a regular data file, not a special filesystem resource.");
      return false;
    }
  } catch {
    if (cancellation?.isCancellationRequested) return false;
    await vscode.window.showErrorMessage(`Open Wrangler could not access ${uri.toString()}.`);
    return false;
  }
  return true;
};
