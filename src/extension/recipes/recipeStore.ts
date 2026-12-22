import type * as vscode from "vscode";
import {
  decodeSavedRecipe,
  decodeSavedRecipeRegistry,
  MAX_RECIPE_STORAGE_BYTES,
  MAX_SAVED_RECIPES,
  type SavedRecipe,
  type SavedRecipeRegistry
} from "../../shared/recipes";

export const RECIPE_STORAGE_KEY = "openWrangler.recipes.v1";

export type SaveRecipeResult =
  { readonly kind: "saved"; readonly recipe: SavedRecipe } | { readonly kind: "failed"; readonly message: string };

export type DeleteRecipeResult =
  | { readonly kind: "deleted"; readonly recipe: SavedRecipe }
  | { readonly kind: "missing" }
  | { readonly kind: "failed"; readonly message: string };

const writeTails = new WeakMap<object, Promise<void>>();

/** Read valid recipes from bounded workspace storage, ignoring corrupt records. */
export function loadSavedRecipes(workspaceState: Pick<vscode.Memento, "get"> | undefined): SavedRecipe[] {
  if (!workspaceState) return [];
  const raw = workspaceState.get<unknown>(RECIPE_STORAGE_KEY);
  if (raw === undefined || !storedValueWithinBudget(raw)) return [];
  return [...decodeSavedRecipeRegistry(raw).recipes];
}

/** Persist one validated recipe, bounded by recipe count and total stored bytes. */
export function saveStoredRecipe(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  candidate: SavedRecipe
): Promise<SaveRecipeResult> {
  if (!workspaceState) {
    return Promise.resolve({
      kind: "failed",
      message: "Open Wrangler could not access workspace storage to save recipes."
    });
  }
  const recipe = decodeSavedRecipe(candidate);
  if (!recipe) {
    return Promise.resolve({
      kind: "failed",
      message: "This cleaning plan cannot be saved as a recipe."
    });
  }
  return enqueueRecipeWrite(workspaceState, async () => {
    const current = loadSavedRecipes(workspaceState);
    const existing = current.findIndex((stored) => stored.id === recipe.id);
    if (existing < 0 && current.length >= MAX_SAVED_RECIPES) {
      return {
        kind: "failed",
        message: `Open Wrangler can save up to ${MAX_SAVED_RECIPES} recipes. Delete a recipe before saving another.`
      };
    }
    const recipes =
      existing >= 0 ? current.map((stored, index) => (index === existing ? recipe : stored)) : [...current, recipe];
    const registry: SavedRecipeRegistry = { version: 1, recipes };
    if (!storedValueWithinBudget(registry)) {
      return {
        kind: "failed",
        message:
          "Saved recipes would exceed the 256 KiB workspace storage limit. Delete a recipe before saving another."
      };
    }
    try {
      await workspaceState.update(RECIPE_STORAGE_KEY, registry);
    } catch {
      return {
        kind: "failed",
        message: "Open Wrangler could not save the recipe to workspace storage. Try again."
      };
    }
    return { kind: "saved", recipe };
  });
}

/** Remove one recipe by id; missing recipes and corrupt storage are handled without throwing. */
export function deleteStoredRecipe(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  id: string
): Promise<DeleteRecipeResult> {
  if (!workspaceState) {
    return Promise.resolve({
      kind: "failed",
      message: "Open Wrangler could not access workspace storage to delete recipes."
    });
  }
  return enqueueRecipeWrite(workspaceState, async () => {
    const current = loadSavedRecipes(workspaceState);
    const removed = current.find((recipe) => recipe.id === id);
    if (!removed) return { kind: "missing" };
    const registry: SavedRecipeRegistry = {
      version: 1,
      recipes: current.filter((recipe) => recipe.id !== id)
    };
    try {
      await workspaceState.update(RECIPE_STORAGE_KEY, registry);
    } catch {
      return {
        kind: "failed",
        message: "Open Wrangler could not delete the recipe from workspace storage. Try again."
      };
    }
    return { kind: "deleted", recipe: removed };
  });
}

function storedValueWithinBudget(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= MAX_RECIPE_STORAGE_BYTES;
  } catch {
    return false;
  }
}

function enqueueRecipeWrite<T>(workspaceState: object, operation: () => Promise<T>): Promise<T> {
  const previous = writeTails.get(workspaceState) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  writeTails.set(workspaceState, tail);
  void tail.then(() => {
    if (writeTails.get(workspaceState) === tail) writeTails.delete(workspaceState);
  });
  return result;
}
