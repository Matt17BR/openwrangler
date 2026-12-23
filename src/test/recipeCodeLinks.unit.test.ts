import { describe, expect, it } from "vitest";
import type { ColumnSchema, TransformStep } from "../shared/protocol";
import {
  hashGeneratedCleanDataCode,
  loadTrackedRecipeRegistry,
  MAX_TRACKED_RECIPE_CODE_PLANS,
  RecipeCodeLinkStore,
  RECIPE_CODE_LINK_STORAGE_KEY,
  sha256CleanDataBlock
} from "../extension/recipes/recipeCodeLinks";
import { extractCleanDataBlock } from "../shared/cleanDataBlock";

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
  { id: "c:value", name: "value", position: 0, rawType: "Float64", type: "float", nullable: true }
];

const steps: TransformStep[] = [
  { id: "floor", kind: "floorNumber", params: { column: { id: "c:value", name: "value" } } }
];

const plan = { backend: "polars" as const, sourceSchema: schema, steps };
const pythonCode = 'def clean_data(df):\n    df = df.copy()\n    df["value"] = df["value"].floor()\n    return df\n';
const rWrapped = [
  "base::evalq({",
  "  clean_data <- function(df) {",
  "    df$value <- floor(df$value)",
  "    df",
  "  }",
  "}, envir = caller_env)",
  ""
].join("\n");

describe("recipe code link store", () => {
  it("records a SHA-256 hash of generated clean_data mapped to its validated plan", async () => {
    const memento = new MemoryMemento();
    const store = new RecipeCodeLinkStore(memento);
    const changes: number[] = [];
    store.onDidChange(() => changes.push(1));
    const entry = await store.record({
      code: pythonCode,
      language: "python",
      plan,
      sourceUri: "file:///workspace/orders.csv",
      sourcePath: "/workspace/orders.csv",
      recordedAt: "2026-12-23T12:00:00.000Z"
    });
    expect(entry).toBeDefined();
    const block = extractCleanDataBlock(pythonCode, "python")!;
    const hash = sha256CleanDataBlock(block);
    expect(entry).toMatchObject({
      hash,
      plan,
      sourceUri: "file:///workspace/orders.csv",
      sourcePath: "/workspace/orders.csv",
      recordedAt: "2026-12-23T12:00:00.000Z"
    });
    expect(store.lookup(hash)).toEqual(entry);
    expect(store.lookup("0".repeat(64))).toBeUndefined();
    expect(store.lookup("not-a-hash")).toBeUndefined();
    expect(changes).toEqual([1]);
    expect(memento.values.get(RECIPE_CODE_LINK_STORAGE_KEY)).toEqual({ version: 1, entries: [entry] });
    expect(loadTrackedRecipeRegistry(memento)).toEqual([entry]);
    expect(pythonCode).not.toContain("openwrangler:");
  });

  it("hashes canonical clean_data blocks without adding comments to generated code", () => {
    const generated = hashGeneratedCleanDataCode(rWrapped, "r")!;
    const standalone = "clean_data <- function(df) {\n  df$value <- floor(df$value)\n  df\n}\n";
    const standaloneHash = sha256CleanDataBlock(extractCleanDataBlock(standalone, "r")!);
    expect(generated.hash).toBe(standaloneHash);
    expect(generated.block.canonicalText).toBe(standalone);
    expect(rWrapped).toContain("clean_data <- function(df) {");
  });

  it("reloads persisted entries and drops corrupt or duplicate storage records", async () => {
    const memento = new MemoryMemento();
    const store = new RecipeCodeLinkStore(memento);
    const entry = await store.record({ code: pythonCode, plan, recordedAt: "2026-12-23T12:00:00.000Z" });
    expect(entry).toBeDefined();
    const restored = new RecipeCodeLinkStore(memento);
    expect(restored.lookup(entry!.hash)).toEqual(entry);
    memento.values.set(RECIPE_CODE_LINK_STORAGE_KEY, {
      version: 1,
      entries: [
        { ...entry, hash: entry!.hash },
        { ...entry, hash: entry!.hash },
        { ...entry, hash: "bad" },
        { ...entry, hash: "a".repeat(64), plan: { ...plan, steps: [] } },
        { ...entry, hash: "b".repeat(64), recordedAt: "yesterday" }
      ]
    });
    expect(loadTrackedRecipeRegistry(memento)).toEqual([entry]);
    memento.values.set(RECIPE_CODE_LINK_STORAGE_KEY, { version: 2, entries: [] });
    expect(loadTrackedRecipeRegistry(memento)).toEqual([]);
  });

  it("retains portable recipe parameters and attaches them to the next matching plan record", async () => {
    const memento = new MemoryMemento();
    const store = new RecipeCodeLinkStore(memento);
    const parameters = [
      { name: "min_date", type: "date" as const },
      { name: "region", type: "string" as const, default: "EMEA" }
    ];
    store.rememberPortableRecipe(plan, parameters, { min_date: "2026-01-01" });
    const entry = await store.record({ code: pythonCode, plan, recordedAt: "2026-12-23T12:00:00.000Z" });
    expect(entry?.parameters).toEqual({
      definitions: parameters,
      values: { min_date: "2026-01-01", region: "EMEA" }
    });
    const restored = new RecipeCodeLinkStore(memento);
    expect(restored.lookup(entry!.hash)?.parameters).toEqual(entry?.parameters);
    store.rememberPortableRecipe(plan, parameters, {});
    expect(store.all()).toHaveLength(1);
  });

  it("preserves recipe parameters and skips redundant workspace writes for unchanged code", async () => {
    const memento = new MemoryMemento();
    const store = new RecipeCodeLinkStore(memento);
    const parameters = [
      { name: "min_date", type: "date" as const },
      { name: "region", type: "string" as const, default: "EMEA" }
    ];
    store.rememberPortableRecipe(plan, parameters, { min_date: "2026-01-01" });
    const first = await store.record({ code: pythonCode, plan, recordedAt: "2026-12-23T12:00:00.000Z" });
    const updateCount = memento.updateCount;
    const second = await store.record({ code: pythonCode, plan, recordedAt: "2026-12-23T12:01:00.000Z" });
    expect(second).toEqual(first);
    expect(second?.parameters).toEqual(first?.parameters);
    expect(memento.updateCount).toBe(updateCount);
    expect(store.all()).toHaveLength(1);
  });

  it("updates an existing hash without duplicating entries and bounds stored plans", async () => {
    const memento = new MemoryMemento();
    const store = new RecipeCodeLinkStore(memento);
    const first = await store.record({ code: pythonCode, plan, recordedAt: "2026-12-23T12:00:00.000Z" });
    const second = await store.record({
      code: pythonCode,
      plan: {
        ...plan,
        steps: [
          steps[0]!,
          { id: "round", kind: "roundNumber", params: { columns: [{ id: "c:value", name: "value" }], decimals: 2 } }
        ]
      },
      recordedAt: "2026-12-23T12:01:00.000Z"
    });
    expect(second?.hash).toBe(first?.hash);
    expect(store.all()).toHaveLength(1);
    expect(store.lookup(first!.hash)?.recordedAt).toBe("2026-12-23T12:01:00.000Z");
    for (let index = 0; index < MAX_TRACKED_RECIPE_CODE_PLANS + 4; index += 1) {
      const code = `def clean_data(df):\n    return df.head(${index + 1})\n`;
      await store.record({ code, plan, recordedAt: "2026-12-23T12:02:00.000Z" });
    }
    expect(store.all()).toHaveLength(MAX_TRACKED_RECIPE_CODE_PLANS);
  });

  it("rejects invalid plans, comments-only code, unknown parameter values, and storage failures", async () => {
    const memento = new MemoryMemento();
    memento.failUpdates = true;
    const store = new RecipeCodeLinkStore(memento);
    expect(await store.record({ code: "# no function here\n", plan })).toBeUndefined();
    expect(await store.record({ code: pythonCode, plan: { ...plan, steps: [] } })).toBeUndefined();
    expect(
      await store.record({
        code: pythonCode,
        plan: { ...plan, steps: [{ id: "custom", kind: "customCode", params: { code: "df" } }] }
      })
    ).toBeUndefined();
    expect(
      await store.record({
        code: pythonCode,
        plan,
        parameters: { definitions: [{ name: "flag", type: "boolean" }], values: { flag: true, extra: false } }
      })
    ).toBeUndefined();
    expect(await store.record({ code: pythonCode, plan })).toBeUndefined();
    expect(store.all()).toEqual([]);
  });
});
