import type { ColumnSchema, DataBackend, RLibrary, TransformStep } from "./protocol";
import { isRLibrary } from "./protocol";
import { isColumnSchemaArray, isRetainedTransformStep } from "./protocolValidation";
import { operationByKind, stepReplaysOnEngine, type FileEngine } from "./operations";
import { hasExactKeys, isRecord } from "./runtimeGuards";
import { savedReferencePolicy } from "./transformStepReferences";

export const MAX_SAVED_RECIPES = 50;
export const MAX_RECIPE_STORAGE_BYTES = 256 * 1024;
export const MAX_RECIPE_NAME_CHARACTERS = 120;
export const MAX_RECIPE_ID_LENGTH = 128;
export const MAX_RECIPE_STEPS = 200;

export type RecipeBackend = Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
export const MAX_RECIPE_SUMMARY_STEPS = 4;

export interface RecipePlan {
  readonly backend: RecipeBackend;
  readonly rLibrary?: RLibrary;
  readonly sourceSchema: readonly ColumnSchema[];
  readonly steps: readonly TransformStep[];
}

export interface SavedRecipe extends RecipePlan {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  readonly savedAt: string;
}

export interface SavedRecipeRegistry {
  readonly version: 1;
  readonly recipes: readonly SavedRecipe[];
}

export function isRecipeBackend(value: unknown): value is RecipeBackend {
  return value === "pandas" || value === "polars" || value === "duckdb" || value === "r";
}

export function recipeOwnEngine(plan: Pick<RecipePlan, "backend" | "rLibrary">): FileEngine {
  return plan.backend === "r" ? { backend: "r", rLibrary: plan.rLibrary ?? "base" } : { backend: plan.backend };
}

/** Whether every recipe step replays on the target engine, preserving R library semantics. */
export function recipeSupportsEngine(
  plan: Pick<RecipePlan, "backend" | "rLibrary" | "steps">,
  engine: FileEngine
): boolean {
  const from = recipeOwnEngine(plan);
  if ((from.backend === "r") !== (engine.backend === "r")) return false;
  if (from.backend === "r" && (engine.rLibrary ?? "base") !== from.rLibrary) return false;
  return plan.steps.every((step) => stepReplaysOnEngine(step, from, engine));
}

export function recipeStepSummary(plan: Pick<RecipePlan, "backend" | "rLibrary" | "steps">): string {
  const count = plan.steps.length;
  const stepTitles = plan.steps.slice(0, MAX_RECIPE_SUMMARY_STEPS).map((step) => operationByKind(step.kind).title);
  const remaining = count - stepTitles.length;
  const steps = `${count} ${count === 1 ? "step" : "steps"}`;
  const backend = plan.backend === "r" ? `r ${plan.rLibrary ?? "base"}` : plan.backend;
  return `${steps} (${backend}): ${stepTitles.join(" -> ")}${remaining > 0 ? ` -> +${remaining} more` : ""}`;
}

/** Validate a portable plan without its saved-recipe identity fields. */
export function decodeRecipePlan(value: unknown): RecipePlan | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["backend", "sourceSchema", "steps"], ["rLibrary"])) return undefined;
  return validateRecipePlan(value.backend, value.rLibrary, value.sourceSchema, value.steps);
}

/** Validate one stored recipe and return a fresh plain-data copy. */
export function decodeSavedRecipe(value: unknown): SavedRecipe | undefined {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["version", "id", "name", "savedAt", "backend", "sourceSchema", "steps"], ["rLibrary"]) ||
    value.version !== 1 ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > MAX_RECIPE_ID_LENGTH ||
    !/^[A-Za-z0-9._-]+$/u.test(value.id) ||
    typeof value.name !== "string" ||
    value.name.length === 0 ||
    value.name !== value.name.trim() ||
    Array.from(value.name).length > MAX_RECIPE_NAME_CHARACTERS ||
    typeof value.savedAt !== "string" ||
    !isCanonicalIsoTimestamp(value.savedAt)
  ) {
    return undefined;
  }
  const plan = validateRecipePlan(value.backend, value.rLibrary, value.sourceSchema, value.steps);
  if (!plan) return undefined;
  return {
    version: 1,
    id: value.id,
    name: value.name,
    savedAt: value.savedAt,
    ...plan
  };
}

/** Build a validated recipe from a captured plan and user-provided name. */
export function createSavedRecipe(
  plan: RecipePlan,
  options: { readonly id: string; readonly name: string; readonly savedAt: string }
): SavedRecipe | undefined {
  return decodeSavedRecipe({
    version: 1,
    id: options.id,
    name: options.name.trim(),
    savedAt: options.savedAt,
    backend: plan.backend,
    ...(plan.rLibrary === undefined ? {} : { rLibrary: plan.rLibrary }),
    sourceSchema: plan.sourceSchema,
    steps: plan.steps
  });
}

/** Decode the bounded workspace registry, skipping corrupt entries without throwing. */
export function decodeSavedRecipeRegistry(value: unknown): SavedRecipeRegistry {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["version", "recipes"]) ||
    value.version !== 1 ||
    !Array.isArray(value.recipes) ||
    value.recipes.length > MAX_SAVED_RECIPES
  ) {
    return { version: 1, recipes: [] };
  }
  const recipes: SavedRecipe[] = [];
  const ids = new Set<string>();
  for (const candidate of value.recipes) {
    const recipe = decodeSavedRecipe(candidate);
    if (!recipe || ids.has(recipe.id)) continue;
    ids.add(recipe.id);
    recipes.push(recipe);
  }
  return { version: 1, recipes };
}

function validateRecipePlan(
  backend: unknown,
  rLibrary: unknown,
  sourceSchemaValue: unknown,
  stepsValue: unknown
): RecipePlan | undefined {
  if (!isRecipeBackend(backend)) return undefined;
  if (rLibrary !== undefined && (backend !== "r" || !isRLibrary(rLibrary))) return undefined;
  if (!isColumnSchemaArray(sourceSchemaValue)) return undefined;
  const sourceSchema = structuredClone(sourceSchemaValue);
  const schemaNames = sourceSchema.map((column) => column.name);
  if (schemaNames.some((name) => name.length === 0) || new Set(schemaNames).size !== schemaNames.length) {
    return undefined;
  }
  if (!Array.isArray(stepsValue) || stepsValue.length === 0 || stepsValue.length > MAX_RECIPE_STEPS) return undefined;
  const sourceNames = new Map(sourceSchema.map((column) => [column.id, column.name]));
  const priorStepIds: string[] = [];
  const steps: TransformStep[] = [];
  for (const candidate of stepsValue) {
    if (!isRetainedTransformStep(candidate) || candidate.kind === "customCode" || candidate.kind === "sqlQuery") {
      return undefined;
    }
    const step = structuredClone(candidate);
    const policy = savedReferencePolicy(step);
    if (typeof policy === "string") return undefined;
    for (const group of policy) {
      for (const { reference } of group.references) {
        if (sourceNames.has(reference.id)) {
          if (reference.name !== sourceNames.get(reference.id)) return undefined;
        } else if (!priorStepIds.some((stepId) => reference.id.startsWith(`c:step:${stepId}:`))) {
          return undefined;
        }
      }
    }
    if (step.kind === "renameColumn" && sourceNames.has(step.params.column.id)) {
      sourceNames.set(step.params.column.id, step.params.newName);
    } else if (step.kind === "dropColumns") {
      for (const { id } of step.params.columns) sourceNames.delete(id);
    } else if (step.kind === "selectColumns") {
      const selected = new Set(step.params.columns.map(({ id }) => id));
      for (const id of [...sourceNames.keys()]) {
        if (!selected.has(id)) sourceNames.delete(id);
      }
    }
    steps.push(step);
    priorStepIds.push(step.id);
  }
  return {
    backend,
    ...(backend === "r" ? { rLibrary: (rLibrary ?? "base") as RLibrary } : {}),
    sourceSchema,
    steps
  };
}

function isCanonicalIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  try {
    return new Date(parsed).toISOString() === value;
  } catch {
    return false;
  }
}
