import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionMetadata } from "../../shared/protocol";
import {
  bindPortableRecipe,
  createPortableRecipe,
  decodePortableRecipeText,
  MAX_PORTABLE_RECIPE_BYTES,
  OWPLAN_RECIPE_SUFFIX,
  serializePortableRecipe,
  type PortableRecipeFile
} from "../../shared/portableRecipe";
import {
  buildPipelineReport,
  validateIpynbReport,
  validateQmdReport,
  type PipelineReportFormat,
  type PipelineReportInput,
  type PipelineReportParameter
} from "../../shared/pipelineReport";
import { isRecipeBackend, type RecipePlan } from "../../shared/recipes";
import { captureExportSourceProtection, type ExportSourceProtection } from "../files/safeFileExport";
import { sessionSourceFileUris } from "../sessionOrigin";
import type { ActiveSessionSnapshot, SessionCoordinator } from "../sessionCoordinator";
import { exportScriptFile } from "../nativeViewsRunnableScript";
import { promptRecipeParameters, reportParametersWithValues } from "./recipeParameterPrompts";
import { hashGeneratedCleanDataCode, type RecipeCodeLinkStore } from "./recipeCodeLinks";

export interface ApplyPlanOptions {
  readonly preferredSourceUri?: string;
  readonly title?: string;
}

export type ApplyPlanHandler = (plan: RecipePlan, options?: ApplyPlanOptions) => Promise<boolean>;

export interface ProductionPipelineCommandDependencies {
  readonly coordinator: SessionCoordinator;
  readonly recipeCodeLinks: RecipeCodeLinkStore;
  readonly applyPlan: ApplyPlanHandler;
}

export type ReadPortableRecipeUriResult =
  { readonly ok: true; readonly recipe: PortableRecipeFile } | { readonly ok: false; readonly message: string };

/** Registers `.owplan.json` and cleaning report commands. */
export function registerProductionPipelineCommands(
  context: vscode.ExtensionContext,
  dependencies: ProductionPipelineCommandDependencies
): void {
  const { coordinator, recipeCodeLinks, applyPlan } = dependencies;
  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.openRecipeFile", async (resource?: unknown) => {
      const selected = await resolveRecipeFileTarget(resource);
      if (!selected) return false;
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showWarningMessage("Trust this workspace before opening a recipe file.");
        return false;
      }
      if (!selected.path.toLowerCase().endsWith(OWPLAN_RECIPE_SUFFIX)) {
        await vscode.window.showWarningMessage("Choose a .owplan.json recipe file.");
        return false;
      }
      const loaded = await readPortableRecipeUri(selected);
      if (!loaded.ok) {
        await vscode.window.showWarningMessage(`Could not open the recipe file: ${loaded.message}`);
        return false;
      }
      const values = await promptRecipeParameters(loaded.recipe.parameters);
      if (!values) return false;
      const bound = bindPortableRecipe(loaded.recipe, values);
      if (!bound.ok) {
        await vscode.window.showWarningMessage(`Could not bind recipe parameters: ${bound.message}`);
        return false;
      }
      recipeCodeLinks.rememberPortableRecipe(bound.plan, loaded.recipe.parameters, values);
      return applyPlan(bound.plan, { title: "Open Recipe File" });
    }),
    vscode.commands.registerCommand("openWrangler.exportRecipeFile", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showWarningMessage("Trust this workspace before exporting a recipe file.");
        return false;
      }
      const snapshot = coordinator.activeSession();
      if (!snapshot) {
        await vscode.window.showInformationMessage(
          "Open a dataframe with confirmed built-in cleaning steps before exporting a recipe file."
        );
        return false;
      }
      const planResult = coordinator.activeRecipePlan?.();
      if (!planResult) {
        await vscode.window.showInformationMessage("Exporting recipe files is unavailable in this extension host.");
        return false;
      }
      if ("kind" in planResult) {
        await vscode.window.showInformationMessage(planResult.message);
        return false;
      }
      const portable = createPortableRecipe(planResult);
      if (!portable.ok) {
        await vscode.window.showWarningMessage(portable.message);
        return false;
      }
      const serialized = serializePortableRecipe(portable.recipe);
      let sourceProtection: ExportSourceProtection;
      try {
        sourceProtection = await captureExportSourceProtection(
          sessionSourceFileUris(snapshot.metadata.source),
          snapshot.sourceProtection
        );
      } catch (error) {
        await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        return false;
      }
      if (!(await requireTrustedWorkspace("export a recipe file"))) return false;
      const destination = await vscode.window.showSaveDialog({
        title: "Export Open Wrangler Recipe File",
        defaultUri: pipelineDefaultExportUri(snapshot, OWPLAN_RECIPE_SUFFIX),
        filters: { "Open Wrangler recipe": ["json"] },
        saveLabel: "Export recipe"
      });
      if (!destination) return false;
      if (!(await requireTrustedWorkspace("export a recipe file"))) return false;
      if (!destination.path.toLowerCase().endsWith(OWPLAN_RECIPE_SUFFIX)) {
        await vscode.window.showWarningMessage("Save Open Wrangler recipe files with the .owplan.json suffix.");
        return false;
      }
      try {
        await exportScriptFile(snapshot, serialized, destination, sourceProtection);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Could not export Open Wrangler recipe file: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
      const destinationLabel = destination.scheme === "file" ? destination.fsPath : destination.toString();
      void vscode.window.showInformationMessage(`Exported Open Wrangler recipe file to ${destinationLabel}.`);
      return true;
    }),
    vscode.commands.registerCommand("openWrangler.exportReport", async () => {
      if (!vscode.workspace.isTrusted) {
        await vscode.window.showWarningMessage("Trust this workspace before exporting a cleaning report.");
        return false;
      }
      const snapshot = coordinator.activeSession();
      if (!snapshot || !snapshot.code.trim() || snapshot.metadata.steps.length === 0) {
        await vscode.window.showInformationMessage(
          "Open a dataframe with at least one applied cleaning step before exporting a report."
        );
        return false;
      }
      if (!isRecipeBackend(snapshot.metadata.backend)) {
        await vscode.window.showWarningMessage("Cleaning reports are unavailable for this dataframe engine.");
        return false;
      }
      const formatChoice = await vscode.window.showQuickPick(
        [
          {
            label: "Jupyter Notebook (.ipynb)",
            description: "Parameterized notebook with data quality summary and generated code",
            format: "ipynb" as const
          },
          {
            label: "Quarto Document (.qmd)",
            description: "Parameterized Quarto report with YAML params and an executable chunk",
            format: "qmd" as const
          }
        ],
        {
          title: "Export Cleaning Report",
          placeHolder: "Choose the report format",
          ignoreFocusOut: true
        }
      );
      if (!formatChoice) return false;
      const format: PipelineReportFormat = formatChoice.format;
      const language = snapshot.metadata.backend === "r" ? "r" : "python";
      await ensureTrackedReportParameters(snapshot, language, coordinator, recipeCodeLinks);
      const reportParameters = reportParametersForSnapshot(snapshot, language, recipeCodeLinks);
      let report: string;
      try {
        const input = pipelineReportInput(snapshot, snapshot.code, language, reportParameters);
        report = buildPipelineReport(input, format);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Could not build the cleaning report: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
      const validationError = format === "ipynb" ? validateIpynbReport(report) : validateQmdReport(report);
      if (validationError) {
        await vscode.window.showErrorMessage(`Could not build a valid cleaning report: ${validationError}`);
        return false;
      }
      let sourceProtection: ExportSourceProtection;
      try {
        sourceProtection = await captureExportSourceProtection(
          sessionSourceFileUris(snapshot.metadata.source),
          snapshot.sourceProtection
        );
      } catch (error) {
        await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        return false;
      }
      if (!(await requireTrustedWorkspace("export a cleaning report"))) return false;
      const suffix = format === "ipynb" ? ".ipynb" : ".qmd";
      const destination = await vscode.window.showSaveDialog({
        title: "Export Cleaning Report",
        defaultUri: pipelineDefaultExportUri(snapshot, suffix),
        filters: format === "ipynb" ? { "Jupyter notebook": ["ipynb"] } : { "Quarto document": ["qmd"] },
        saveLabel: "Export report"
      });
      if (!destination) return false;
      if (!(await requireTrustedWorkspace("export a cleaning report"))) return false;
      const current = coordinator.sessionSnapshot?.(snapshot.sessionId);
      if (!current || current.metadata.revision !== snapshot.metadata.revision) {
        await vscode.window.showWarningMessage(
          "The dataframe changed before the cleaning report could be exported. Try again."
        );
        return false;
      }
      try {
        await exportScriptFile(snapshot, report, destination, sourceProtection);
      } catch (error) {
        await vscode.window.showErrorMessage(
          `Could not export the cleaning report: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
      const destinationLabel = destination.scheme === "file" ? destination.fsPath : destination.toString();
      void vscode.window.showInformationMessage(`Exported Open Wrangler report to ${destinationLabel}.`);
      return true;
    })
  );
}

/** Reads, bounds, decodes, and validates one workspace `.owplan.json` file. */
export async function readPortableRecipeUri(uri: vscode.Uri): Promise<ReadPortableRecipeUriResult> {
  if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") {
    return { ok: false, message: "Choose a local or remote workspace .owplan.json file." };
  }
  if (!uri.path.toLowerCase().endsWith(OWPLAN_RECIPE_SUFFIX)) {
    return { ok: false, message: "Recipe files must use the .owplan.json suffix." };
  }
  try {
    const stat = await vscode.workspace.fs.stat?.(uri);
    if (stat && stat.size > MAX_PORTABLE_RECIPE_BYTES) {
      return { ok: false, message: "The recipe file exceeds the 512 KiB recipe limit." };
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.byteLength > MAX_PORTABLE_RECIPE_BYTES) {
      return { ok: false, message: "The recipe file exceeds the 512 KiB recipe limit." };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, message: "The recipe file is not valid UTF-8 text." };
    }
    const decoded = decodePortableRecipeText(text);
    return decoded.ok ? decoded : { ok: false, message: decoded.message };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "The recipe file could not be read." };
  }
}

export function pipelineReportInput(
  snapshot: Pick<ActiveSessionSnapshot, "metadata">,
  code: string,
  language: "python" | "r",
  parameters: readonly PipelineReportParameter[]
): PipelineReportInput {
  const metadata: SessionMetadata = snapshot.metadata;
  if (!isRecipeBackend(metadata.backend)) throw new TypeError("Unsupported report backend.");
  return {
    sourceLabel: metadata.source.label,
    backend: metadata.backend,
    ...(metadata.backend === "r" ? { rLibrary: metadata.rLibrary } : {}),
    language,
    shape: { rows: metadata.shape.rows, columns: metadata.shape.columns },
    schema: metadata.schema,
    ...(metadata.stats ? { stats: metadata.stats } : {}),
    steps: metadata.steps,
    code,
    parameters
  };
}

async function ensureTrackedReportParameters(
  snapshot: ActiveSessionSnapshot,
  language: "python" | "r",
  coordinator: SessionCoordinator,
  store: RecipeCodeLinkStore
): Promise<void> {
  if (typeof coordinator.activeRecipePlan !== "function") return;
  const plan = coordinator.activeRecipePlan({ allowCopiedPlan: true });
  if (!plan || "kind" in plan) return;
  const source = snapshot.metadata.source;
  try {
    await store.record({
      code: snapshot.code,
      language,
      plan,
      ...(source.uri ? { sourceUri: source.uri } : {}),
      ...(source.kind === "file" && source.path ? { sourcePath: source.path } : {})
    });
  } catch {
    // Report export keeps working without optional recipe parameter metadata.
  }
}

function reportParametersForSnapshot(
  snapshot: ActiveSessionSnapshot,
  language: "python" | "r",
  store: RecipeCodeLinkStore
): readonly PipelineReportParameter[] {
  const generated = hashGeneratedCleanDataCode(snapshot.code, language);
  if (!generated) return [];
  const tracked = store.lookup(generated.hash);
  if (!tracked?.parameters) return [];
  return reportParametersWithValues(tracked.parameters.definitions, tracked.parameters.values);
}

async function resolveRecipeFileTarget(resource: unknown): Promise<vscode.Uri | undefined> {
  if (resource instanceof vscode.Uri) return resource;
  const selected = await vscode.window.showOpenDialog({
    title: "Open Recipe File",
    canSelectMany: false,
    canSelectFiles: true,
    canSelectFolders: false,
    filters: { "Open Wrangler recipe": ["json"] }
  });
  return selected?.[0];
}

async function requireTrustedWorkspace(action: string): Promise<boolean> {
  if (vscode.workspace.isTrusted) return true;
  void vscode.window.showWarningMessage(`Trust this workspace before Open Wrangler can ${action}.`);
  return false;
}

function pipelineDefaultExportUri(snapshot: ActiveSessionSnapshot, suffix: string): vscode.Uri {
  const source = snapshot.metadata.source;
  const baseName = path.basename(source.label, path.extname(source.label));
  const fileName = `${baseName || "cleaned-data"}${suffix}`;
  if (source.kind === "file" && source.path) {
    try {
      const sourceUri = source.uri ? vscode.Uri.parse(source.uri, true) : vscode.Uri.file(source.path);
      if (sourceUri.scheme === "file" || sourceUri.scheme === "vscode-remote") {
        return vscode.Uri.joinPath(sourceUri, "..", fileName);
      }
    } catch {
      // Fall back to the workspace or process directory for malformed source metadata.
    }
  }
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  return workspace ? vscode.Uri.joinPath(workspace, fileName) : vscode.Uri.file(path.join(process.cwd(), fileName));
}
