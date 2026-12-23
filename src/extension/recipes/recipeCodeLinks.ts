import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type * as vscode from "vscode";
import {
  extractCleanDataBlock,
  type CleanDataBlockLanguage,
  type ScannedCleanDataBlock
} from "../../shared/cleanDataBlock";
import {
  decodeRecipeParameters,
  isValidRecipeParameterValue,
  type PortableRecipeFile,
  type RecipeParameterDefinition,
  type RecipeParameterValue
} from "../../shared/portableRecipe";
import { decodeRecipePlan, type RecipePlan } from "../../shared/recipes";
import { hasExactKeys, hasUnpairedSurrogate, isRecord } from "../../shared/runtimeGuards";

export const RECIPE_CODE_LINK_STORAGE_KEY = "openWrangler.recipeCodeLinks.v1";
export const MAX_TRACKED_RECIPE_CODE_PLANS = 128;
export const MAX_TRACKED_RECIPE_STORAGE_BYTES = 512 * 1024;

export interface TrackedRecipeParameters {
  readonly definitions: readonly RecipeParameterDefinition[];
  readonly values: Readonly<Record<string, RecipeParameterValue>>;
}

export interface TrackedRecipeCodePlan {
  readonly hash: string;
  readonly plan: RecipePlan;
  readonly sourceUri?: string;
  readonly sourcePath?: string;
  readonly parameters?: TrackedRecipeParameters;
  readonly recordedAt: string;
}

export interface RecordRecipeCodePlanOptions {
  readonly code: string;
  readonly language?: CleanDataBlockLanguage;
  readonly plan: RecipePlan;
  readonly sourceUri?: string;
  readonly sourcePath?: string;
  readonly parameters?: {
    readonly definitions: readonly RecipeParameterDefinition[];
    readonly values: Readonly<Record<string, RecipeParameterValue>>;
  };
  readonly recordedAt?: string;
}

interface TrackedRecipeRegistry {
  readonly version: 1;
  readonly entries: readonly TrackedRecipeCodePlan[];
}

const HASH = /^[0-9a-f]{64}$/u;
const MAX_SOURCE_FIELD_LENGTH = 4_096;

/** Hashes canonical dedented clean_data block text with SHA-256. */
export function sha256CleanDataBlock(block: Pick<ScannedCleanDataBlock, "canonicalText">): string {
  return createHash("sha256").update(block.canonicalText, "utf8").digest("hex");
}

export function hashGeneratedCleanDataCode(
  code: string,
  language?: CleanDataBlockLanguage
): { readonly hash: string; readonly block: ScannedCleanDataBlock } | undefined {
  const block = extractCleanDataBlock(code, language);
  if (!block) return undefined;
  return { block, hash: sha256CleanDataBlock(block) };
}

/**
 * Bounded workspace-state map from generated clean_data SHA-256 hashes to
 * validated plans. Writes are serialized so concurrent session updates cannot
 * overwrite newer records.
 */
export class RecipeCodeLinkStore {
  private entries: TrackedRecipeCodePlan[];
  private readonly pendingParameters: Array<{
    readonly plan: RecipePlan;
    readonly parameters: RecipeParameterDefinition[];
    readonly values: Record<string, RecipeParameterValue>;
  }> = [];
  private readonly listeners = new Set<() => void>();
  private writeTail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined) {
    this.entries = loadTrackedRecipeRegistry(workspaceState);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      }
    };
  }

  lookup(hash: string): TrackedRecipeCodePlan | undefined {
    if (!HASH.test(hash)) return undefined;
    return this.entries.find((entry) => entry.hash === hash);
  }

  all(): readonly TrackedRecipeCodePlan[] {
    return [...this.entries];
  }

  /** Remembers the portable parameter values used to open a recipe so later code records keep them. */
  rememberPortableRecipe(
    plan: RecipePlan,
    definitions: readonly RecipeParameterDefinition[],
    values: Readonly<Record<string, RecipeParameterValue>>
  ): void {
    const decoded = decodeRecipeParameters(definitions);
    const validatedPlan = decodeRecipePlan(plan);
    if (!decoded.ok || !validatedPlan) return;
    const validatedValues = validateParameterValues(decoded.parameters, values);
    if (!validatedValues) return;
    this.pendingParameters.push({
      plan: validatedPlan,
      parameters: [...decoded.parameters],
      values: validatedValues
    });
    if (this.pendingParameters.length > MAX_TRACKED_RECIPE_CODE_PLANS) this.pendingParameters.shift();
  }

  async record(options: RecordRecipeCodePlanOptions): Promise<TrackedRecipeCodePlan | undefined> {
    if (this.disposed) return undefined;
    const generated = hashGeneratedCleanDataCode(options.code, options.language);
    if (!generated) return undefined;
    const plan = decodeRecipePlan(options.plan);
    if (!plan || plan.steps.length === 0) return undefined;
    const explicitParameters = options.parameters
      ? validateTrackedParameters(options.parameters.definitions, options.parameters.values)
      : undefined;
    if (options.parameters && !explicitParameters) return undefined;
    const parameters = explicitParameters ?? this.takePendingParameters(plan);
    const sourceUri = validSourceField(options.sourceUri);
    const sourcePath = validSourceField(options.sourcePath);
    const recordedAt = validRecordedAt(options.recordedAt) ?? new Date().toISOString();
    const entry: TrackedRecipeCodePlan = {
      hash: generated.hash,
      plan,
      ...(sourceUri ? { sourceUri } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      ...(parameters ? { parameters } : {}),
      recordedAt
    };
    return this.enqueueWrite(async () => {
      if (this.disposed) return undefined;
      const existing = this.entries.find((candidate) => candidate.hash === entry.hash);
      const nextEntry: TrackedRecipeCodePlan =
        entry.parameters || !existing?.parameters ? entry : { ...entry, parameters: existing.parameters };
      if (existing && sameTrackedRecipeContent(existing, nextEntry)) return existing;
      const next = [...this.entries.filter((candidate) => candidate.hash !== entry.hash), nextEntry].slice(
        -MAX_TRACKED_RECIPE_CODE_PLANS
      );
      const registry: TrackedRecipeRegistry = { version: 1, entries: next };
      if (!registryWithinBudget(registry)) return undefined;
      if (this.workspaceState) {
        try {
          await this.workspaceState.update(RECIPE_CODE_LINK_STORAGE_KEY, registry);
        } catch {
          return undefined;
        }
      }
      if (this.disposed) return undefined;
      this.entries = next;
      this.emitChange();
      return nextEntry;
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
  }

  private takePendingParameters(plan: RecipePlan): TrackedRecipeParameters | undefined {
    for (let index = this.pendingParameters.length - 1; index >= 0; index -= 1) {
      const candidate = this.pendingParameters[index]!;
      if (!isDeepStrictEqual(candidate.plan, plan)) continue;
      this.pendingParameters.splice(index, 1);
      return { definitions: candidate.parameters, values: candidate.values };
    }
    return undefined;
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeTail.catch(() => undefined).then(operation);
    this.writeTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // CodeLens refreshes must never destabilize session updates.
      }
    }
  }
}

export function loadTrackedRecipeRegistry(
  workspaceState: Pick<vscode.Memento, "get"> | undefined
): TrackedRecipeCodePlan[] {
  if (!workspaceState) return [];
  const raw = workspaceState.get<unknown>(RECIPE_CODE_LINK_STORAGE_KEY);
  if (raw === undefined || !registryWithinBudget(raw)) return [];
  return decodeTrackedRecipeRegistry(raw);
}

function decodeTrackedRecipeRegistry(value: unknown): TrackedRecipeCodePlan[] {
  if (!isRecord(value) || !hasExactKeys(value, ["version", "entries"]) || value.version !== 1) return [];
  if (!Array.isArray(value.entries) || value.entries.length > MAX_TRACKED_RECIPE_CODE_PLANS) return [];
  const entries: TrackedRecipeCodePlan[] = [];
  const hashes = new Set<string>();
  for (const candidate of value.entries) {
    const entry = decodeTrackedRecipe(candidate);
    if (!entry || hashes.has(entry.hash)) continue;
    hashes.add(entry.hash);
    entries.push(entry);
  }
  return entries;
}

function decodeTrackedRecipe(value: unknown): TrackedRecipeCodePlan | undefined {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["hash", "plan", "recordedAt"], ["sourceUri", "sourcePath", "parameters"]) ||
    typeof value.hash !== "string" ||
    !HASH.test(value.hash) ||
    !validRecordedAt(value.recordedAt)
  ) {
    return undefined;
  }
  const plan = decodeRecipePlan(value.plan);
  if (!plan || plan.steps.length === 0) return undefined;
  const sourceUri = value.sourceUri === undefined ? undefined : validSourceField(value.sourceUri);
  if (value.sourceUri !== undefined && !sourceUri) return undefined;
  const sourcePath = value.sourcePath === undefined ? undefined : validSourceField(value.sourcePath);
  if (value.sourcePath !== undefined && !sourcePath) return undefined;
  let parameters: TrackedRecipeParameters | undefined;
  if (value.parameters !== undefined) {
    if (!isRecord(value.parameters) || !hasExactKeys(value.parameters, ["definitions", "values"])) return undefined;
    parameters = validateTrackedParameters(value.parameters.definitions, value.parameters.values);
    if (!parameters) return undefined;
  }
  return {
    hash: value.hash,
    plan,
    ...(sourceUri ? { sourceUri } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(parameters ? { parameters } : {}),
    recordedAt: value.recordedAt as string
  };
}

function sameTrackedRecipeContent(left: TrackedRecipeCodePlan, right: TrackedRecipeCodePlan): boolean {
  return (
    left.hash === right.hash &&
    left.sourceUri === right.sourceUri &&
    left.sourcePath === right.sourcePath &&
    isDeepStrictEqual(left.plan, right.plan) &&
    isDeepStrictEqual(left.parameters, right.parameters)
  );
}

function validateTrackedParameters(
  definitionsValue: unknown,
  valuesValue: unknown
): TrackedRecipeParameters | undefined {
  const decoded = decodeRecipeParameters(definitionsValue);
  if (!decoded.ok) return undefined;
  if (!isRecord(valuesValue)) return undefined;
  const values = validateParameterValues(decoded.parameters, valuesValue);
  if (!values) return undefined;
  return Object.freeze({
    definitions: Object.freeze(decoded.parameters),
    values: Object.freeze(values)
  });
}

function validateParameterValues(
  definitions: readonly RecipeParameterDefinition[],
  values: Readonly<Record<string, unknown>>
): Record<string, RecipeParameterValue> | undefined {
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  const result: Record<string, RecipeParameterValue> = {};
  for (const key of Object.keys(values)) {
    if (!byName.has(key)) return undefined;
  }
  for (const definition of definitions) {
    const candidate = Object.prototype.hasOwnProperty.call(values, definition.name)
      ? values[definition.name]
      : definition.default;
    if (candidate === undefined || !isValidRecipeParameterValue(definition.type, candidate)) return undefined;
    result[definition.name] = candidate;
  }
  return result;
}

function validSourceField(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SOURCE_FIELD_LENGTH &&
    !hasUnpairedSurrogate(value) &&
    !value.includes("\0")
    ? value
    : undefined;
}

function validRecordedAt(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  try {
    return new Date(parsed).toISOString() === value ? value : undefined;
  } catch {
    return undefined;
  }
}

function registryWithinBudget(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= MAX_TRACKED_RECIPE_STORAGE_BYTES;
  } catch {
    return false;
  }
}

export type { PortableRecipeFile };
