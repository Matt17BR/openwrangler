import * as vscode from "vscode";
import {
  formatRecipeParameterValue,
  parseRecipeParameterInput,
  recipeParameterTypeLabel,
  type RecipeParameterDefinition,
  type RecipeParameterValue
} from "../../shared/portableRecipe";
import type { PipelineReportParameter } from "../../shared/pipelineReport";

/** Prompts for each typed recipe parameter, pre-filling declared defaults. */
export async function promptRecipeParameters(
  parameters: readonly RecipeParameterDefinition[]
): Promise<Record<string, RecipeParameterValue> | undefined> {
  const values: Record<string, RecipeParameterValue> = {};
  for (const parameter of parameters) {
    const initial =
      parameter.default === undefined ? "" : formatRecipeParameterValue(parameter.type, parameter.default);
    const description = parameter.description?.trim();
    const answer = await vscode.window.showInputBox({
      title: "Open Wrangler Recipe Parameters",
      prompt: description
        ? `${parameter.name} (${recipeParameterTypeLabel(parameter.type)}): ${description}`
        : `Enter ${recipeParameterTypeLabel(parameter.type).toLowerCase()} for “${parameter.name}”.`,
      placeHolder: parameter.type === "date" ? "YYYY-MM-DD" : undefined,
      value: initial,
      ignoreFocusOut: true,
      validateInput: (candidate) => {
        const parsed = parseRecipeParameterInput(parameter.type, candidate);
        return parsed.ok ? undefined : parsed.message;
      }
    });
    if (answer === undefined) return undefined;
    const parsed = parseRecipeParameterInput(parameter.type, answer);
    if (!parsed.ok) {
      void vscode.window.showWarningMessage(parsed.message);
      return undefined;
    }
    values[parameter.name] = parsed.value;
  }
  return values;
}

export function reportParametersWithValues(
  definitions: readonly RecipeParameterDefinition[],
  values: Readonly<Record<string, RecipeParameterValue>>
): PipelineReportParameter[] {
  const entries: PipelineReportParameter[] = [];
  for (const definition of definitions) {
    const value = Object.prototype.hasOwnProperty.call(values, definition.name)
      ? values[definition.name]
      : definition.default;
    if (value !== undefined) {
      entries.push({ name: definition.name, type: definition.type, value });
    }
  }
  return entries;
}
