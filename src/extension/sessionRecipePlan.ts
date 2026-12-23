import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type { ErrorResponse, SessionSource } from "../shared/protocol";
import { engineLabel, isReadOnlySource, isRLibrary } from "../shared/protocol";
import type { FileEngine } from "../shared/operations";
import { decodeRecipePlan, isRecipeBackend, recipeSupportsEngine, type RecipePlan } from "../shared/recipes";
import type { FilePlanColumnMappingChooser, FilePlanOpenContext, OpenWranglerBridge } from "./dataBridge";
import {
  assertSeparateSessionSource,
  captureExportSourceProtection,
  type SessionSourceProtection
} from "./files/safeFileExport";
import { protocolError } from "./sessionResponseCommitter";
import { sessionSourceFileUris } from "./sessionOrigin";
import type { InitialFilePlan } from "./sessionRuntimeEstablisher";

export interface RecipeFilePlanOptions {
  readonly baseDelegate: OpenWranglerBridge;
  readonly recipe: RecipePlan;
  readonly source: SessionSource;
  readonly chooseColumnMapping: FilePlanColumnMappingChooser;
  readonly targetEngine?: FileEngine;
  readonly otherFileSessions: () => readonly {
    readonly source: SessionSource;
    readonly protection: SessionSourceProtection | undefined;
  }[];
  readonly createPlanBridge: (plan: InitialFilePlan, targetDelegate: OpenWranglerBridge) => OpenWranglerBridge;
}

export function createRecipeFilePlan({
  baseDelegate,
  recipe,
  source,
  chooseColumnMapping,
  targetEngine,
  otherFileSessions,
  createPlanBridge
}: RecipeFilePlanOptions): FilePlanOpenContext | ErrorResponse {
  if (source.kind !== "file" || isReadOnlySource(source))
    return protocolError("invalid_recipe_target", "Saved recipes can only be applied to editable data files.", true);
  if (!vscode.workspace.isTrusted)
    return protocolError("workspace_untrusted", "Trust this workspace before applying a saved recipe.", true);
  const decoded = decodeRecipePlan(recipe);
  if (!decoded)
    return protocolError("invalid_recipe", "This saved recipe is not valid. Delete it and save the plan again.", true);
  const backend = targetEngine?.backend ?? decoded.backend;
  if (!isRecipeBackend(backend))
    return protocolError(
      "recipe_incompatible",
      "The selected dataframe engine is not supported for saved recipes.",
      true
    );
  const rLibrary = backend === "r" ? (targetEngine?.rLibrary ?? decoded.rLibrary ?? "base") : undefined;
  if (backend === "r" && !isRLibrary(rLibrary))
    return protocolError("recipe_incompatible", "Choose a supported R dataframe library.", true);
  if (backend !== "r" && targetEngine?.rLibrary !== undefined)
    return protocolError("recipe_incompatible", "An R library can be chosen only for an R recipe target.", true);
  const engine: FileEngine = backend === "r" ? { backend: "r", rLibrary } : { backend };
  if (!recipeSupportsEngine(decoded, engine))
    return protocolError(
      "recipe_incompatible",
      `This saved recipe uses steps that ${engineLabel(engine.backend, engine.rLibrary)} cannot run.`,
      true
    );
  let target: SessionSource | undefined;
  const plan: InitialFilePlan = {
    backend,
    ...(backend === "r" ? { rLibrary } : {}),
    importOptions: structuredClone(source.importOptions),
    sourceSchema: structuredClone(decoded.sourceSchema),
    steps: structuredClone(decoded.steps),
    chooseColumnMapping,
    matchRawType: backend === decoded.backend,
    isCurrent: () => vscode.workspace.isTrusted,
    assertTargetAvailable: async (selectedSource, protection) => {
      if (target && !isDeepStrictEqual(target, selectedSource)) throw new Error("The selected target changed.");
      target ??= structuredClone(selectedSource);
      for (const other of otherFileSessions()) {
        if (other.source.kind !== "file") continue;
        const otherProtection = await captureExportSourceProtection(
          sessionSourceFileUris(other.source),
          other.protection
        );
        assertSeparateSessionSource(protection, otherProtection);
      }
    }
  };
  return {
    backend,
    ...(backend === "r" ? { rLibrary: plan.rLibrary } : {}),
    importOptions: structuredClone(plan.importOptions),
    isCurrent: plan.isCurrent,
    createBridge: (targetDelegate) => {
      if (!plan.isCurrent()) throw new Error("Trust this workspace before applying a saved recipe.");
      if (backend === "r" ? !targetDelegate : targetDelegate !== undefined)
        throw new Error("The copied plan requires its own matching target runtime.");
      return createPlanBridge(plan, targetDelegate ?? baseDelegate);
    }
  };
}
