import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { FileEngine } from "../../shared/operations";
import type { DataBackend, SessionSource } from "../../shared/protocol";
import { engineLabel } from "../../shared/protocol";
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
import { configuredRLibrary } from "../configuration";
import type {
  CancellationTokenLike,
  FilePlanColumnMappingRequest,
  FilePlanOpenContext,
  OpenWranglerBridge
} from "../dataBridge";
import type { RFileBridgeFactory } from "../files/fileOpen";
import { detectImportOptions } from "../files/importOptions";
import { formatQuickPickName } from "../quickPickName";
import { OpenWranglerPanel } from "../webviewPanel";
import type { ApplyPlanOptions } from "./productionPipelineCommands";
import { deleteStoredRecipe, loadSavedRecipes, saveStoredRecipe } from "./recipeStore";

type FileDataBackend = Extract<DataBackend, "polars" | "duckdb" | "pandas" | "r">;

export interface RecipeCommandHost {
  readonly context: vscode.ExtensionContext;
  readonly bridge: OpenWranglerBridge;
  readonly createRBridge?: RFileBridgeFactory;
  readonly isDisposed: () => boolean;
  readonly supportedFileTypes: ReadonlySet<string>;
  readonly fileType: (uri: vscode.Uri) => string;
  readonly getEnabledFileTypes: () => string[];
  readonly getConfiguredBackend: () => FileDataBackend | "auto";
  readonly validateFileTarget: (uri: vscode.Uri) => Promise<boolean>;
  readonly fileSource: (uri: vscode.Uri, importOptions?: SessionSource["importOptions"]) => SessionSource;
  readonly chooseFilePlanColumnMapping: (
    request: FilePlanColumnMappingRequest,
    cancellation?: CancellationTokenLike
  ) => Promise<ReadonlyMap<string, string> | undefined>;
}

export interface RecipeFileCommandService {
  readonly applyRecipePlan: (plan: RecipePlan, options?: ApplyPlanOptions) => Promise<boolean>;
}

export function registerRecipeCommands(host: RecipeCommandHost): RecipeFileCommandService {
  const {
    context,
    bridge,
    createRBridge,
    isDisposed,
    supportedFileTypes,
    fileType,
    getEnabledFileTypes,
    getConfiguredBackend,
    validateFileTarget,
    fileSource,
    chooseFilePlanColumnMapping
  } = host;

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

  const applyRecipePlan = async (recipe: RecipePlan, options: ApplyPlanOptions = {}): Promise<boolean> => {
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
          isDisposed() ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation)
      );
      if (isDisposed()) return false;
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
        if (!targetChoice || isDisposed()) return false;
        if (targetChoice.target === "active") {
          const engineChoice = await chooseRecipeTargetEngine(recipe, active.engine, "current");
          if (isDisposed()) return false;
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
              isDisposed() ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation)
          );
          if (isDisposed()) return false;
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
    if (!selected || isDisposed() || !vscode.workspace.isTrusted) return false;
    if (!(await validateFileTarget(selected))) return false;
    const importOptions = await detectImportOptions(selected);
    if (isDisposed() || !vscode.workspace.isTrusted) return false;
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
      if (isDisposed()) return false;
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
          isDisposed() ? Promise.resolve(undefined) : chooseFilePlanColumnMapping(request, cancellation),
        engineChoice.engine
      );
      if ("kind" in candidate) {
        await vscode.window.showInformationMessage(candidate.message);
        return false;
      }
      captured = candidate;
      if (isDisposed() || !captured.isCurrent() || !vscode.workspace.isTrusted) return false;
      if (captured.backend === "r") {
        if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
        targetBridge = await createRBridge(source, captured.createBridge);
      } else targetBridge = captured.createBridge();
      if (isDisposed() || !captured.isCurrent() || !vscode.workspace.isTrusted) return false;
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
      if (!isDisposed()) await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      if (!handedOff && captured?.backend === "r") targetBridge?.onIdle?.();
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("openWrangler.saveRecipe", async () => {
      if (isDisposed()) return;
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
        if (name === undefined || isDisposed()) return;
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
          if (isDisposed()) return;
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
        if (decision === undefined || isDisposed()) return;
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
        if (isDisposed()) return;
        if (result.kind === "failed") {
          await vscode.window.showWarningMessage(result.message);
          return;
        }
        await vscode.window.showInformationMessage(`Updated recipe “${result.recipe.name}”.`);
        return;
      }
    }),
    vscode.commands.registerCommand("openWrangler.applyRecipe", async () => {
      if (isDisposed()) return;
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
      if (!selected || isDisposed()) return;
      await applyRecipePlan(selected.recipe);
    }),
    vscode.commands.registerCommand("openWrangler.renameRecipe", async () => {
      if (isDisposed()) return;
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
      if (!selected || isDisposed()) return;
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
      if (name === undefined || isDisposed()) return;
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
      if (isDisposed()) return;
      if (result.kind === "failed") {
        await vscode.window.showWarningMessage(result.message);
        return;
      }
      await vscode.window.showInformationMessage(`Renamed recipe to “${result.recipe.name}”.`);
    }),
    vscode.commands.registerCommand("openWrangler.deleteRecipe", async () => {
      if (isDisposed()) return;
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
      if (!selected || isDisposed()) return;
      const answer = await vscode.window.showWarningMessage(
        `Delete saved recipe “${selected.recipe.name}”?`,
        { modal: true },
        "Delete Recipe"
      );
      if (answer !== "Delete Recipe" || isDisposed()) return;
      const result = await deleteStoredRecipe(context.workspaceState, selected.recipe.id);
      if (isDisposed()) return;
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

  return { applyRecipePlan };
}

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
