import { describe, expect, it } from "vitest";
import type { ColumnSchema, TransformStep } from "../shared/protocol";
import {
  createSavedRecipe,
  decodeRecipePlan,
  decodeSavedRecipe,
  decodeSavedRecipeRegistry,
  MAX_RECIPE_STEPS,
  MAX_SAVED_RECIPES,
  recipeOwnEngine,
  recipeStepSummary,
  recipeSupportsEngine,
  type RecipePlan,
  type SavedRecipe
} from "../shared/recipes";
import {
  deleteStoredRecipe,
  loadSavedRecipes,
  RECIPE_STORAGE_KEY,
  saveStoredRecipe
} from "../extension/recipes/recipeStore";

class MemoryMemento {
  readonly values = new Map<string, unknown>();
  failUpdates = false;
  updateCount = 0;

  get<T>(key: string, fallback?: T): T | undefined {
    return (this.values.has(key) ? this.values.get(key) : fallback) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.updateCount += 1;
    if (this.failUpdates) throw new Error("/private/path should not leak");
    this.values.set(key, value);
  }
}

const schema: ColumnSchema[] = [
  { id: "c:value", name: "value", position: 0, rawType: "Float64", type: "float", nullable: true },
  { id: "c:label", name: "label", position: 1, rawType: "String", type: "string", nullable: true }
];

const steps: TransformStep[] = [
  {
    id: "rename",
    kind: "renameColumn",
    params: { column: { id: "c:value", name: "value" }, newName: "amount" }
  },
  {
    id: "formula",
    kind: "formula",
    params: {
      leftColumn: { id: "c:value", name: "amount" },
      rightColumn: { id: "c:label", name: "label" },
      operator: "add",
      newColumn: "total"
    }
  },
  { id: "floor", kind: "floorNumber", params: { column: { id: "c:step:formula:0", name: "total" } } }
];

const plan: RecipePlan = {
  backend: "polars",
  sourceSchema: schema,
  steps
};

const recipe: SavedRecipe = {
  version: 1,
  id: "recipe-1",
  name: "Orders cleanup",
  savedAt: "2026-12-22T12:00:00.000Z",
  ...plan
};

describe("saved recipes model", () => {
  it("round-trips a validated recipe and keeps input objects untouched", () => {
    const decoded = decodeSavedRecipe(recipe);
    expect(decoded).toEqual(recipe);
    expect(decoded).not.toBe(recipe);
    expect(decoded?.sourceSchema).not.toBe(recipe.sourceSchema);
    expect(decoded?.steps).not.toBe(recipe.steps);
    expect(decodeRecipePlan(plan)).toEqual(plan);
  });

  it("defaults R recipes without a library to base and preserves an explicit library", () => {
    expect(decodeSavedRecipe({ ...recipe, backend: "r" })).toMatchObject({ backend: "r", rLibrary: "base" });
    expect(decodeSavedRecipe({ ...recipe, backend: "r", rLibrary: "collapse" })).toMatchObject({
      backend: "r",
      rLibrary: "collapse"
    });
  });

  it("trims the requested recipe name and rejects empty or overlong names", () => {
    const created = createSavedRecipe(plan, {
      id: "recipe-2",
      name: "  Monthly report  ",
      savedAt: recipe.savedAt
    });
    expect(created?.name).toBe("Monthly report");
    expect(createSavedRecipe(plan, { id: "recipe-2", name: "   ", savedAt: recipe.savedAt })).toBeUndefined();
    expect(createSavedRecipe(plan, { id: "recipe-2", name: "x".repeat(121), savedAt: recipe.savedAt })).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["array", []],
    ["wrong version", { ...recipe, version: 2 }],
    ["draft field", { ...recipe, draftStep: steps[0] }],
    ["source path", { ...recipe, path: "/workspace/private.csv" }],
    ["import options", { ...recipe, importOptions: { delimiter: ";" } }],
    ["bad backend", { ...recipe, backend: "sqlite" }],
    ["R library on Python", { ...recipe, rLibrary: "base" }],
    ["unknown R library", { ...recipe, backend: "r", rLibrary: "other" }],
    ["invalid timestamp", { ...recipe, savedAt: "yesterday" }],
    ["non-canonical timestamp", { ...recipe, savedAt: "2026-12-22T12:00:00Z" }],
    ["missing id", { ...recipe, id: undefined }],
    ["unsafe id", { ...recipe, id: "bad id" }],
    ["empty name", { ...recipe, name: "" }],
    ["untrimmed name", { ...recipe, name: " Orders cleanup " }],
    ["overlong name", { ...recipe, name: "x".repeat(121) }],
    ["empty schema name", { ...recipe, sourceSchema: [{ ...schema[0], name: "" }, schema[1]] }],
    ["duplicate schema names", { ...recipe, sourceSchema: [schema[0], { ...schema[1], name: "value" }] }],
    ["empty steps", { ...recipe, steps: [] }],
    ["too many steps", { ...recipe, steps: Array.from({ length: MAX_RECIPE_STEPS + 1 }, () => steps[0]) }],
    [
      "custom code step",
      {
        ...recipe,
        steps: [{ id: "custom", kind: "customCode", params: { code: "df = df" } }]
      }
    ],
    [
      "SQL query step",
      {
        ...recipe,
        steps: [{ id: "sql", kind: "sqlQuery", params: { query: "SELECT * FROM df" } }]
      }
    ],
    [
      "unknown source column",
      {
        ...recipe,
        steps: [{ id: "bad", kind: "lowerText", params: { column: { id: "c:missing", name: "value" } } }]
      }
    ],
    [
      "stale source column name",
      {
        ...recipe,
        steps: [{ id: "bad", kind: "lowerText", params: { column: { id: "c:value", name: "old_value" } } }]
      }
    ],
    [
      "unknown derived output",
      {
        ...recipe,
        steps: [{ id: "bad", kind: "lowerText", params: { column: { id: "c:step:missing:0", name: "total" } } }]
      }
    ],
    [
      "later derived output",
      {
        ...recipe,
        steps: [
          { id: "first", kind: "lowerText", params: { column: { id: "c:step:second:0", name: "later" } } },
          { id: "second", kind: "lowerText", params: { column: { id: "c:label", name: "label" } } }
        ]
      }
    ],
    [
      "old name after rename",
      {
        ...recipe,
        steps: [steps[0], { id: "bad", kind: "lowerText", params: { column: { id: "c:value", name: "value" } } }]
      }
    ],
    [
      "reference to dropped source column",
      {
        ...recipe,
        steps: [
          { id: "drop", kind: "dropColumns", params: { columns: [{ id: "c:value", name: "value" }] } },
          { id: "bad", kind: "lowerText", params: { column: { id: "c:value", name: "value" } } }
        ]
      }
    ],
    [
      "reference to unselected source column",
      {
        ...recipe,
        steps: [
          { id: "keep", kind: "selectColumns", params: { columns: [{ id: "c:label", name: "label" }] } },
          { id: "bad", kind: "lowerText", params: { column: { id: "c:value", name: "value" } } }
        ]
      }
    ]
  ])("rejects malformed or stale recipe records: %s", (_label, candidate) => {
    expect(decodeSavedRecipe(candidate)).toBeUndefined();
  });

  it("accepts references to renamed source columns and earlier step outputs", () => {
    const decoded = decodeSavedRecipe({
      ...recipe,
      steps: [
        steps[0],
        {
          id: "derive",
          kind: "lowerText",
          params: { column: { id: "c:value", name: "amount" }, newColumn: "slug" }
        },
        { id: "drop", kind: "dropColumns", params: { columns: [{ id: "c:step:derive:0", name: "slug" }] } }
      ]
    });
    expect(decoded?.steps).toHaveLength(3);
  });

  it("ignores corrupt registry shapes and skips invalid or duplicate entries", () => {
    expect(decodeSavedRecipeRegistry(null)).toEqual({ version: 1, recipes: [] });
    expect(decodeSavedRecipeRegistry({ version: 2, recipes: [recipe] })).toEqual({ version: 1, recipes: [] });
    expect(decodeSavedRecipeRegistry({ version: 1, recipes: "not an array" })).toEqual({
      version: 1,
      recipes: []
    });
    expect(
      decodeSavedRecipeRegistry({
        version: 1,
        recipes: Array.from({ length: MAX_SAVED_RECIPES + 1 }, (_, index) => ({
          ...recipe,
          id: `recipe-${index}`
        }))
      })
    ).toEqual({ version: 1, recipes: [] });
    const valid = { ...recipe, id: "valid" };
    const duplicate = { ...recipe, id: "valid", name: "Duplicate" };
    const second = { ...recipe, id: "second", name: "Second recipe" };
    expect(
      decodeSavedRecipeRegistry({
        version: 1,
        recipes: [valid, { version: 1, id: "broken" }, duplicate, second, null]
      })
    ).toEqual({ version: 1, recipes: [valid, second] });
  });
});

describe("saved recipe compatibility and summaries", () => {
  const renameStep = steps[0]!;
  const formulaStep = steps[1]!;
  const explodeStep: TransformStep = {
    id: "explode",
    kind: "explodeList",
    params: { column: { id: "c:value", name: "value" } }
  };
  const structStep: TransformStep = {
    id: "struct",
    kind: "extractStructFields",
    params: {
      column: { id: "c:value", name: "value" },
      fields: [{ field: "inner", newColumn: "inner" }]
    }
  };
  const rReplaceStep: TransformStep = {
    id: "replace",
    kind: "replaceMatches",
    params: {
      columns: [{ id: "c:value", name: "value" }],
      find: "a",
      replacement: "b",
      matchCase: true,
      wholeCell: false,
      spelling: "r"
    }
  };

  it("summarizes the recorded backend and first steps with a truncation count", () => {
    expect(recipeStepSummary({ backend: "polars", steps: [renameStep] })).toBe("1 step (polars): Rename column");
    expect(recipeStepSummary({ backend: "r", rLibrary: "collapse", steps: [renameStep, formulaStep] })).toBe(
      "2 steps (r collapse): Rename column -> Formula column"
    );
    const many = Array.from({ length: 6 }, () => renameStep);
    expect(recipeStepSummary({ backend: "duckdb", steps: many })).toBe(
      "6 steps (duckdb): Rename column -> Rename column -> Rename column -> Rename column -> +2 more"
    );
  });

  it("checks compatible Python engines and keeps R library semantics", () => {
    const renamePlan: RecipePlan = { backend: "polars", sourceSchema: schema, steps: [renameStep] };
    expect(recipeOwnEngine(renamePlan)).toEqual({ backend: "polars" });
    expect(recipeSupportsEngine(renamePlan, { backend: "pandas" })).toBe(true);
    expect(recipeSupportsEngine(renamePlan, { backend: "duckdb" })).toBe(true);
    expect(recipeSupportsEngine(renamePlan, { backend: "r", rLibrary: "base" })).toBe(false);

    const explodePlan: RecipePlan = { backend: "polars", sourceSchema: schema, steps: [explodeStep] };
    expect(recipeSupportsEngine(explodePlan, { backend: "pandas" })).toBe(false);
    expect(recipeSupportsEngine(explodePlan, { backend: "duckdb" })).toBe(false);
    expect(recipeSupportsEngine(explodePlan, { backend: "polars" })).toBe(true);

    const structPlan: RecipePlan = { backend: "polars", sourceSchema: schema, steps: [structStep] };
    expect(recipeSupportsEngine(structPlan, { backend: "pandas" })).toBe(false);
    expect(recipeSupportsEngine(structPlan, { backend: "duckdb" })).toBe(true);

    const rPlan: RecipePlan = {
      backend: "r",
      rLibrary: "dplyr",
      sourceSchema: schema,
      steps: [renameStep, rReplaceStep]
    };
    expect(recipeOwnEngine(rPlan)).toEqual({ backend: "r", rLibrary: "dplyr" });
    expect(recipeSupportsEngine(rPlan, { backend: "r", rLibrary: "dplyr" })).toBe(true);
    expect(recipeSupportsEngine(rPlan, { backend: "r", rLibrary: "base" })).toBe(false);
    expect(recipeSupportsEngine(rPlan, { backend: "polars" })).toBe(false);

    const portableRPlan: RecipePlan = {
      backend: "r",
      rLibrary: "base",
      sourceSchema: schema,
      steps: [
        {
          ...rReplaceStep,
          params: { ...rReplaceStep.params, spelling: "portable" }
        }
      ]
    };
    expect(recipeSupportsEngine(portableRPlan, { backend: "r", rLibrary: "base" })).toBe(true);
    expect(recipeSupportsEngine(portableRPlan, { backend: "pandas" })).toBe(false);
  });
});

describe("saved recipe storage", () => {
  it("persists validated recipes in workspace state without source paths or import options", async () => {
    const workspaceState = new MemoryMemento();
    const stored = await saveStoredRecipe(workspaceState, recipe);
    expect(stored).toEqual({ kind: "saved", recipe });
    expect(loadSavedRecipes(workspaceState)).toEqual([recipe]);
    const raw = workspaceState.get<unknown>(RECIPE_STORAGE_KEY);
    expect(raw).toEqual({ version: 1, recipes: [recipe] });
    const serialized = JSON.stringify(raw);
    expect(serialized).not.toContain("importOptions");
    expect(serialized).not.toContain("/workspace/");
  });

  it("rejects invalid recipes and storage updates without leaking thrown details", async () => {
    const workspaceState = new MemoryMemento();
    await expect(saveStoredRecipe(workspaceState, { ...recipe, name: "" })).resolves.toEqual({
      kind: "failed",
      message: "This cleaning plan cannot be saved as a recipe."
    });
    expect(workspaceState.updateCount).toBe(0);

    workspaceState.failUpdates = true;
    await expect(saveStoredRecipe(workspaceState, recipe)).resolves.toEqual({
      kind: "failed",
      message: "Open Wrangler could not save the recipe to workspace storage. Try again."
    });
    await expect(deleteStoredRecipe(workspaceState, recipe.id)).resolves.toEqual({ kind: "missing" });
    workspaceState.values.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [recipe] });
    await expect(deleteStoredRecipe(workspaceState, recipe.id)).resolves.toEqual({
      kind: "failed",
      message: "Open Wrangler could not delete the recipe from workspace storage. Try again."
    });
  });

  it("enforces the recipe count limit and allows replacement or deletion", async () => {
    const workspaceState = new MemoryMemento();
    for (let index = 0; index < MAX_SAVED_RECIPES; index += 1) {
      await expect(saveStoredRecipe(workspaceState, { ...recipe, id: `recipe-${index}` })).resolves.toMatchObject({
        kind: "saved"
      });
    }
    await expect(saveStoredRecipe(workspaceState, { ...recipe, id: "overflow" })).resolves.toEqual({
      kind: "failed",
      message: `Open Wrangler can save up to ${MAX_SAVED_RECIPES} recipes. Delete a recipe before saving another.`
    });
    await expect(
      saveStoredRecipe(workspaceState, { ...recipe, id: "recipe-0", name: "Replaced" })
    ).resolves.toMatchObject({ kind: "saved", recipe: { name: "Replaced" } });
    expect(loadSavedRecipes(workspaceState)).toHaveLength(MAX_SAVED_RECIPES);
    expect(loadSavedRecipes(workspaceState)[0]?.name).toBe("Replaced");

    await expect(deleteStoredRecipe(workspaceState, "recipe-1")).resolves.toEqual({
      kind: "deleted",
      recipe: { ...recipe, id: "recipe-1" }
    });
    await expect(deleteStoredRecipe(workspaceState, "recipe-1")).resolves.toEqual({ kind: "missing" });
    expect(loadSavedRecipes(workspaceState)).toHaveLength(MAX_SAVED_RECIPES - 1);
    await expect(saveStoredRecipe(workspaceState, { ...recipe, id: "replacement" })).resolves.toMatchObject({
      kind: "saved"
    });
  });

  it("ignores oversized stored registries and rejects writes that exceed the size budget", async () => {
    const workspaceState = new MemoryMemento();
    const hugeSchema: ColumnSchema[] = Array.from({ length: 400 }, (_, position) => ({
      id: `c:${position}`,
      name: `column_${position}_${"x".repeat(700)}`,
      position,
      rawType: "String",
      type: "string",
      nullable: true
    }));
    const hugeRecipe: SavedRecipe = {
      ...recipe,
      id: "huge",
      sourceSchema: hugeSchema,
      steps: [
        {
          id: "lower",
          kind: "lowerText",
          params: { column: { id: "c:0", name: hugeSchema[0]!.name } }
        }
      ]
    };
    expect(decodeSavedRecipe(hugeRecipe)).toEqual(hugeRecipe);

    workspaceState.values.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [hugeRecipe] });
    expect(loadSavedRecipes(workspaceState)).toEqual([]);

    workspaceState.values.clear();
    await expect(saveStoredRecipe(workspaceState, recipe)).resolves.toMatchObject({ kind: "saved" });
    await expect(saveStoredRecipe(workspaceState, hugeRecipe)).resolves.toEqual({
      kind: "failed",
      message: "Saved recipes would exceed the 256 KiB workspace storage limit. Delete a recipe before saving another."
    });
    expect(loadSavedRecipes(workspaceState)).toEqual([recipe]);
  });

  it("treats corrupt stored data as empty and ignores oversized raw values", async () => {
    const workspaceState = new MemoryMemento();
    workspaceState.values.set(RECIPE_STORAGE_KEY, { version: 1, recipes: [{ broken: true }] });
    expect(loadSavedRecipes(workspaceState)).toEqual([]);
    workspaceState.values.set(RECIPE_STORAGE_KEY, { version: 1, padding: "x".repeat(300 * 1024) });
    expect(loadSavedRecipes(workspaceState)).toEqual([]);
    await expect(saveStoredRecipe(workspaceState, recipe)).resolves.toMatchObject({ kind: "saved" });
    expect(loadSavedRecipes(workspaceState)).toEqual([recipe]);
  });

  it("serializes concurrent writes so no saved recipe is lost", async () => {
    const workspaceState = new MemoryMemento();
    await Promise.all([
      saveStoredRecipe(workspaceState, { ...recipe, id: "one" }),
      saveStoredRecipe(workspaceState, { ...recipe, id: "two" }),
      saveStoredRecipe(workspaceState, { ...recipe, id: "three" })
    ]);
    expect(loadSavedRecipes(workspaceState).map((stored) => stored.id)).toEqual(["one", "two", "three"]);
  });

  it("returns safe failures when workspace storage is unavailable", async () => {
    await expect(saveStoredRecipe(undefined, recipe)).resolves.toEqual({
      kind: "failed",
      message: "Open Wrangler could not access workspace storage to save recipes."
    });
    await expect(deleteStoredRecipe(undefined, recipe.id)).resolves.toEqual({
      kind: "failed",
      message: "Open Wrangler could not access workspace storage to delete recipes."
    });
    expect(loadSavedRecipes(undefined)).toEqual([]);
  });
});
