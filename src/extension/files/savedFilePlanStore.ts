import * as vscode from "vscode";
import type { ColumnSchema, SessionMetadata } from "../../shared/protocol";
import { decodeRecipePlan, isRecipeBackend, type RecipePlan } from "../../shared/recipes";
import { hasExactKeys, isRecord } from "../../shared/runtimeGuards";

export const AUTO_SAVED_FILE_PLANS_STORAGE_KEY = "openWrangler.autoSavedFilePlans.v1";
export const MAX_AUTO_SAVED_FILE_PLANS = 32;

export interface AutoSavedFilePlan {
  readonly uri: string;
  readonly savedAt: string;
  readonly recipe: RecipePlan;
}

interface AutoSavedFilePlanRegistry {
  readonly version: 1;
  readonly entries: readonly AutoSavedFilePlan[];
}

const writeTails = new WeakMap<object, Promise<void>>();

/** Build a validated RecipePlan from an active editable file session, or undefined when not eligible. */
export function buildAutoSavedRecipe(
  metadata: SessionMetadata,
  sourceSchema: readonly ColumnSchema[] | undefined
): RecipePlan | undefined {
  if (!sourceSchema || metadata.steps.length === 0 || !isRecipeBackend(metadata.backend)) return undefined;
  return decodeRecipePlan({
    backend: metadata.backend,
    ...(metadata.backend === "r" ? { rLibrary: metadata.rLibrary ?? "base" } : {}),
    sourceSchema,
    steps: metadata.steps
  });
}

/** Return the most recently auto-saved plan for one canonical file URI, if valid. */
export function getAutoSavedFilePlan(
  workspaceState: Pick<vscode.Memento, "get"> | undefined,
  uri: vscode.Uri
): AutoSavedFilePlan | undefined {
  if (!workspaceState) return undefined;
  const canonicalUri = uri.toString();
  const entries = decodeRegistry(workspaceState.get<unknown>(AUTO_SAVED_FILE_PLANS_STORAGE_KEY));
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.uri === canonicalUri) return entry;
  }
  return undefined;
}

/** Persist the latest confirmed cleaning plan for one file URI in bounded workspace state. */
export function rememberAutoSavedFilePlan(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  uri: vscode.Uri,
  recipe: RecipePlan
): Promise<void> {
  if (!workspaceState) return Promise.resolve();
  const validated = decodeRecipePlan(recipe);
  if (!validated || validated.steps.length === 0) return Promise.resolve();
  return enqueueWrite(workspaceState, async () => {
    const canonicalUri = uri.toString();
    const entries = decodeRegistry(workspaceState.get<unknown>(AUTO_SAVED_FILE_PLANS_STORAGE_KEY));
    const retained = entries.filter((entry) => entry.uri !== canonicalUri);
    retained.push({
      uri: canonicalUri,
      savedAt: new Date().toISOString(),
      recipe: validated
    });
    const bounded = retained.slice(-MAX_AUTO_SAVED_FILE_PLANS);
    const registry: AutoSavedFilePlanRegistry = { version: 1, entries: bounded };
    await workspaceState.update(AUTO_SAVED_FILE_PLANS_STORAGE_KEY, registry);
  });
}

/** Remove any auto-saved cleaning plan for one file URI. */
export function clearAutoSavedFilePlan(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  uri: vscode.Uri
): Promise<void> {
  if (!workspaceState) return Promise.resolve();
  return enqueueWrite(workspaceState, async () => {
    const canonicalUri = uri.toString();
    const entries = decodeRegistry(workspaceState.get<unknown>(AUTO_SAVED_FILE_PLANS_STORAGE_KEY));
    const retained = entries.filter((entry) => entry.uri !== canonicalUri);
    if (retained.length === entries.length) return;
    const registry: AutoSavedFilePlanRegistry = { version: 1, entries: retained };
    await workspaceState.update(AUTO_SAVED_FILE_PLANS_STORAGE_KEY, registry);
  });
}

function enqueueWrite(
  workspaceState: Pick<vscode.Memento, "get" | "update">,
  task: () => Promise<void>
): Promise<void> {
  const owner = workspaceState as object;
  const previous = writeTails.get(owner) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  writeTails.set(owner, next);
  void next.then(
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    },
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    }
  );
  return next;
}

function decodeRegistry(value: unknown): AutoSavedFilePlan[] {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["version", "entries"]) ||
    value.version !== 1 ||
    !Array.isArray(value.entries)
  ) {
    return [];
  }
  const decoded: AutoSavedFilePlan[] = [];
  const candidates = value.entries.slice(-MAX_AUTO_SAVED_FILE_PLANS);
  for (const candidate of candidates) {
    if (
      !isRecord(candidate) ||
      !hasExactKeys(candidate, ["uri", "savedAt", "recipe"]) ||
      typeof candidate.uri !== "string" ||
      candidate.uri.length === 0 ||
      typeof candidate.savedAt !== "string" ||
      candidate.savedAt.length === 0
    ) {
      continue;
    }
    const recipe = decodeRecipePlan(candidate.recipe);
    if (!recipe || recipe.steps.length === 0) continue;
    decoded.push({ uri: candidate.uri, savedAt: candidate.savedAt, recipe });
  }
  return decoded;
}
