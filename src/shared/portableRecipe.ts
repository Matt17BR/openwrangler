import type { ColumnSchema, DataBackend, RLibrary, TransformStep } from "./protocol";
import { isRLibrary } from "./protocol";
import { isColumnSchemaArray, isRetainedTransformStep } from "./protocolValidation";
import { operationByKind } from "./operations";
import { decodeRecipePlan, isRecipeBackend, MAX_RECIPE_STEPS, type RecipePlan } from "./recipes";
import { hasAtMostStrictUtf8Bytes } from "./extractStructFields";
import { hasExactKeys, hasUnpairedSurrogate, isRecord } from "./runtimeGuards";
import { parseStrictJson } from "./strictJson.cjs";

export const OWPLAN_RECIPE_SUFFIX = ".owplan.json";
export const MAX_PORTABLE_RECIPE_BYTES = 512 * 1024;
export const MAX_PORTABLE_RECIPE_PARAMETERS = 32;
export const MAX_RECIPE_PARAMETER_NAME_LENGTH = 64;
export const MAX_RECIPE_PARAMETER_TEXT_CHARACTERS = 2048;
export const MAX_RECIPE_PARAMETER_DESCRIPTION_CHARACTERS = 280;

export type RecipeParameterType = "string" | "integer" | "number" | "boolean" | "date" | "datetime";
export type RecipeParameterValue = string | number | boolean;

export interface RecipeParameterDefinition {
  readonly name: string;
  readonly type: RecipeParameterType;
  readonly default?: RecipeParameterValue;
  readonly description?: string;
}

export interface PortableRecipeParameterReference {
  readonly $parameter: string;
}

export interface PortableRecipeFile {
  readonly version: 1;
  readonly backend: Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
  readonly rLibrary?: RLibrary;
  readonly sourceSchema: readonly ColumnSchema[];
  readonly parameters: readonly RecipeParameterDefinition[];
  readonly steps: readonly unknown[];
}

export type PortableRecipeDecodeResult =
  { readonly ok: true; readonly recipe: PortableRecipeFile } | { readonly ok: false; readonly message: string };

export type PortableRecipeBindResult =
  { readonly ok: true; readonly plan: RecipePlan } | { readonly ok: false; readonly message: string };

export type RecipeParameterInputResult =
  { readonly ok: true; readonly value: RecipeParameterValue } | { readonly ok: false; readonly message: string };

const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const PARAMETER_TYPES: readonly RecipeParameterType[] = ["string", "integer", "number", "boolean", "date", "datetime"];
const DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DATETIME_TEXT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:Z|([+-])(\d{2}):(\d{2}))?$/u;

const INTEGER_ONLY_KEYS = new Set([
  "count",
  "seed",
  "decimals",
  "offset",
  "window",
  "amount",
  "index",
  "row",
  "group",
  "binCount",
  "maxGap"
]);
const NUMERIC_KEYS = new Set(["percentage"]);
const ANY_VALUE_KEYS = new Set(["value", "secondValue", "trueValue", "falseValue", "missingValue"]);
const STRING_VALUE_KEYS = new Set(["find", "replacement", "timezone", "delimiter", "prefix", "format", "pattern"]);
const THRESHOLD_ARRAY_KEY = "thresholds";

/** Strictly decodes a portable `.owplan.json` recipe object. */
export function decodePortableRecipe(value: unknown): PortableRecipeDecodeResult {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["version", "backend", "sourceSchema", "parameters", "steps"], ["rLibrary"])
  ) {
    return invalid(
      "This recipe file must contain version, backend, sourceSchema, parameters, and steps in strict JSON."
    );
  }
  if (value.version !== 1) return invalid("Unsupported Open Wrangler recipe version. Expected version 1.");
  if (!isRecipeBackend(value.backend)) return invalid("The recipe backend is not a supported editable engine.");
  if (value.rLibrary !== undefined && (value.backend !== "r" || !isRLibrary(value.rLibrary))) {
    return invalid("An R library can be set only for an R recipe with a supported library name.");
  }
  if (!isColumnSchemaArray(value.sourceSchema)) return invalid("The recipe source schema is malformed.");
  const sourceSchema = structuredClone(value.sourceSchema);
  const schemaNames = sourceSchema.map((column) => column.name);
  if (schemaNames.some((name) => name.length === 0) || new Set(schemaNames).size !== schemaNames.length) {
    return invalid("The recipe source schema requires unique, non-empty column names.");
  }
  const parametersResult = decodeRecipeParameters(value.parameters);
  if (!parametersResult.ok) return invalid(parametersResult.message);
  const parameters = parametersResult.parameters;
  const parameterTypes = new Map(parameters.map((parameter) => [parameter.name, parameter.type]));

  if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > MAX_RECIPE_STEPS) {
    return invalid(`A recipe must contain between 1 and ${MAX_RECIPE_STEPS} cleaning steps.`);
  }

  const usedParameters = new Set<string>();
  const steps: unknown[] = [];
  for (const [index, step] of value.steps.entries()) {
    const result = decodePortableStep(step, index, parameterTypes, usedParameters);
    if (!result.ok) return invalid(result.message);
    steps.push(result.step);
  }
  for (const parameter of parameters) {
    if (!usedParameters.has(parameter.name)) {
      return invalid(`Recipe parameter “${parameter.name}” is not referenced by any step.`);
    }
  }
  let sampleSteps: unknown;
  try {
    sampleSteps = sampleRecipeSteps(steps, parameterTypes);
  } catch {
    return invalid("The recipe cleaning plan is not valid for its source schema.");
  }
  const samplePlan = decodeRecipePlan({
    backend: value.backend,
    ...(value.backend === "r" ? { rLibrary: value.rLibrary ?? "base" } : {}),
    sourceSchema,
    steps: sampleSteps
  });
  if (!samplePlan) return invalid("The recipe cleaning plan is not valid for its source schema.");

  return {
    ok: true,
    recipe: {
      version: 1,
      backend: value.backend,
      ...(value.backend === "r" ? { rLibrary: (value.rLibrary ?? "base") as RLibrary } : {}),
      sourceSchema,
      parameters,
      steps: steps as readonly unknown[]
    }
  };
}

/** Parses strict JSON text and validates the portable recipe. */
export function decodePortableRecipeText(text: string): PortableRecipeDecodeResult {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text, { maxBytes: MAX_PORTABLE_RECIPE_BYTES, maxDepth: 128 });
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "The recipe file is not valid JSON.");
  }
  return decodePortableRecipe(parsed);
}

/** Serializes a validated portable recipe as canonical pretty-printed JSON. */
export function serializePortableRecipe(recipe: PortableRecipeFile): string {
  const decoded = decodePortableRecipe(recipe);
  if (!decoded.ok) throw new TypeError(decoded.message);
  const value = decoded.recipe;
  const ordered: Record<string, unknown> = {
    version: value.version,
    backend: value.backend,
    ...(value.backend === "r" ? { rLibrary: value.rLibrary ?? "base" } : {}),
    sourceSchema: value.sourceSchema,
    parameters: value.parameters,
    steps: value.steps
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Builds a portable recipe from a concrete validated plan with no parameters by default. */
export function createPortableRecipe(
  plan: RecipePlan,
  parameters: readonly RecipeParameterDefinition[] = []
): PortableRecipeDecodeResult {
  const decodedPlan = decodeRecipePlan(plan);
  if (!decodedPlan) return invalid("This cleaning plan is not valid as a portable recipe.");
  return decodePortableRecipe({
    version: 1,
    backend: decodedPlan.backend,
    ...(decodedPlan.backend === "r" ? { rLibrary: decodedPlan.rLibrary ?? "base" } : {}),
    sourceSchema: decodedPlan.sourceSchema,
    parameters,
    steps: decodedPlan.steps
  });
}

/** Strictly decodes and validates the typed parameter list. */
export function decodeRecipeParameters(value: unknown):
  | {
      readonly ok: true;
      readonly parameters: readonly RecipeParameterDefinition[];
    }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  if (!Array.isArray(value) || value.length > MAX_PORTABLE_RECIPE_PARAMETERS) {
    return {
      ok: false,
      message: `A recipe may declare at most ${MAX_PORTABLE_RECIPE_PARAMETERS} parameters.`
    };
  }
  const names = new Set<string>();
  const parameters: RecipeParameterDefinition[] = [];
  for (const [index, candidate] of value.entries()) {
    if (!isRecord(candidate) || !hasExactKeys(candidate, ["name", "type"], ["default", "description"])) {
      return { ok: false, message: `Recipe parameter ${index + 1} has an invalid shape.` };
    }
    if (
      typeof candidate.name !== "string" ||
      candidate.name.length > MAX_RECIPE_PARAMETER_NAME_LENGTH ||
      !PARAMETER_NAME.test(candidate.name)
    ) {
      return {
        ok: false,
        message: `Recipe parameter ${index + 1} needs an identifier name with at most ${MAX_RECIPE_PARAMETER_NAME_LENGTH} ASCII characters.`
      };
    }
    if (names.has(candidate.name)) {
      return { ok: false, message: `Recipe parameter “${candidate.name}” is declared more than once.` };
    }
    if (!isRecipeParameterType(candidate.type)) {
      return { ok: false, message: `Recipe parameter “${candidate.name}” has an unsupported type.` };
    }
    if (
      candidate.description !== undefined &&
      (typeof candidate.description !== "string" ||
        candidate.description.length > MAX_RECIPE_PARAMETER_DESCRIPTION_CHARACTERS ||
        hasUnpairedSurrogate(candidate.description))
    ) {
      return {
        ok: false,
        message: `Recipe parameter “${candidate.name}” has an invalid description.`
      };
    }
    if (candidate.default !== undefined && !isValidRecipeParameterValue(candidate.type, candidate.default)) {
      return {
        ok: false,
        message: `Recipe parameter “${candidate.name}” has a default that does not match its type.`
      };
    }
    names.add(candidate.name);
    parameters.push({
      name: candidate.name,
      type: candidate.type,
      ...(candidate.default === undefined ? {} : { default: candidate.default as RecipeParameterValue }),
      ...(candidate.description === undefined ? {} : { description: candidate.description as string })
    });
  }
  return { ok: true, parameters };
}

/** Binds typed runtime parameters and returns a concrete validated recipe plan. */
export function bindPortableRecipe(
  recipe: PortableRecipeFile,
  values: Readonly<Record<string, RecipeParameterValue>> = {}
): PortableRecipeBindResult {
  const decoded = decodePortableRecipe(recipe);
  if (!decoded.ok) return decoded;
  const parameterNames = new Set(decoded.recipe.parameters.map((parameter) => parameter.name));
  for (const key of Object.keys(values)) {
    if (!parameterNames.has(key)) {
      return { ok: false, message: `Unknown recipe parameter “${key}”.` };
    }
  }
  const boundValues = new Map<string, RecipeParameterValue>();
  for (const parameter of decoded.recipe.parameters) {
    const candidate = Object.prototype.hasOwnProperty.call(values, parameter.name)
      ? values[parameter.name]
      : parameter.default;
    if (candidate === undefined) {
      return { ok: false, message: `Recipe parameter “${parameter.name}” requires a value.` };
    }
    if (!isValidRecipeParameterValue(parameter.type, candidate)) {
      return {
        ok: false,
        message: `Recipe parameter “${parameter.name}” must be a valid ${parameter.type}.`
      };
    }
    boundValues.set(parameter.name, candidate);
  }
  let boundSteps: unknown;
  try {
    boundSteps = substituteRecipeParameters(decoded.recipe.steps, boundValues);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Recipe parameters could not be bound." };
  }
  const plan = decodeRecipePlan({
    backend: decoded.recipe.backend,
    ...(decoded.recipe.backend === "r" ? { rLibrary: decoded.recipe.rLibrary ?? "base" } : {}),
    sourceSchema: decoded.recipe.sourceSchema,
    steps: boundSteps
  });
  if (!plan) {
    return {
      ok: false,
      message: "The parameter values do not produce a valid cleaning plan for this recipe."
    };
  }
  return { ok: true, plan };
}

export function isRecipeParameterType(value: unknown): value is RecipeParameterType {
  return typeof value === "string" && (PARAMETER_TYPES as readonly string[]).includes(value);
}

export function isValidRecipeParameterValue(type: RecipeParameterType, value: unknown): value is RecipeParameterValue {
  switch (type) {
    case "string":
      return (
        typeof value === "string" &&
        Array.from(value).length <= MAX_RECIPE_PARAMETER_TEXT_CHARACTERS &&
        !value.includes("\0") &&
        !hasUnpairedSurrogate(value) &&
        hasAtMostStrictUtf8Bytes(value, MAX_RECIPE_PARAMETER_TEXT_CHARACTERS * 4)
      );
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "date":
      return typeof value === "string" && isValidRecipeDate(value);
    case "datetime":
      return typeof value === "string" && isValidRecipeDatetime(value);
    default:
      return false;
  }
}

export function parseRecipeParameterInput(type: RecipeParameterType, raw: string): RecipeParameterInputResult {
  if (type === "string") {
    return isValidRecipeParameterValue("string", raw)
      ? { ok: true, value: raw }
      : {
          ok: false,
          message: `Enter at most ${MAX_RECIPE_PARAMETER_TEXT_CHARACTERS} characters without NUL.`
        };
  }
  const trimmed = raw.trim();
  if (type === "boolean") {
    const normalized = trimmed.toLowerCase();
    if (normalized === "true") return { ok: true, value: true };
    if (normalized === "false") return { ok: true, value: false };
    return { ok: false, message: "Enter true or false." };
  }
  if (type === "integer") {
    if (!/^[+-]?\d+$/u.test(trimmed)) return { ok: false, message: "Enter a whole number." };
    const value = Number(trimmed);
    return isValidRecipeParameterValue("integer", value)
      ? { ok: true, value }
      : { ok: false, message: "Enter a safe whole number." };
  }
  if (type === "number") {
    if (trimmed.length === 0) return { ok: false, message: "Enter a finite number." };
    const value = Number(trimmed);
    return isValidRecipeParameterValue("number", value)
      ? { ok: true, value }
      : { ok: false, message: "Enter a finite number." };
  }
  if (type === "date") {
    return isValidRecipeDate(trimmed)
      ? { ok: true, value: trimmed }
      : { ok: false, message: "Enter a valid calendar date as YYYY-MM-DD." };
  }
  return isValidRecipeDatetime(trimmed)
    ? { ok: true, value: trimmed }
    : { ok: false, message: "Enter a valid ISO date and time such as 2026-01-31T09:30:00Z." };
}

export function formatRecipeParameterValue(type: RecipeParameterType, value: RecipeParameterValue): string {
  if (type === "boolean") return value === true ? "true" : "false";
  return String(value);
}

export function recipeParameterTypeLabel(type: RecipeParameterType): string {
  switch (type) {
    case "string":
      return "Text";
    case "integer":
      return "Whole number";
    case "number":
      return "Number";
    case "boolean":
      return "True or false";
    case "date":
      return "Date (YYYY-MM-DD)";
    case "datetime":
      return "Date and time (ISO 8601)";
  }
}

function invalid(message: string): PortableRecipeDecodeResult {
  return { ok: false, message };
}

function decodePortableStep(
  value: unknown,
  index: number,
  parameterTypes: ReadonlyMap<string, RecipeParameterType>,
  usedParameters: Set<string>
): { readonly ok: true; readonly step: unknown } | { readonly ok: false; readonly message: string } {
  const label = `Recipe step ${index + 1}`;
  if (!isRecord(value) || !hasExactKeys(value, ["id", "kind", "params"])) {
    return { ok: false, message: `${label} must contain only id, kind, and params.` };
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > 128 ||
    hasUnpairedSurrogate(value.id) ||
    value.id.includes("\0") ||
    isParameterReference(value.id)
  ) {
    return { ok: false, message: `${label} has an invalid id.` };
  }
  if (typeof value.kind !== "string" || value.kind === "customCode" || value.kind === "sqlQuery") {
    return { ok: false, message: `${label} uses an unsupported operation for portable recipes.` };
  }
  let operation;
  try {
    operation = operationByKind(value.kind as TransformStep["kind"]);
  } catch {
    return { ok: false, message: `${label} uses an unknown operation kind.` };
  }
  if (!isRecord(value.params)) return { ok: false, message: `${label} must have an object params value.` };
  const allowedKeys = new Set([...operation.required, ...operation.optional]);
  for (const key of Object.keys(value.params)) {
    if (!allowedKeys.has(key)) return { ok: false, message: `${label} has an unsupported parameter “${key}”.` };
  }
  for (const key of operation.required) {
    if (!Object.prototype.hasOwnProperty.call(value.params, key)) {
      return { ok: false, message: `${label} is missing required parameter “${key}”.` };
    }
  }
  const scan = scanStepParameters(value.kind, value.params, [], parameterTypes, usedParameters, label);
  if (!scan.ok) return scan;
  const step = {
    id: value.id,
    kind: value.kind,
    params: structuredClone(value.params)
  };
  if (!scan.hasReference && !isRetainedTransformStep(step)) {
    return { ok: false, message: `${label} is not a valid cleaning step.` };
  }
  return { ok: true, step };
}

function scanStepParameters(
  stepKind: string,
  value: unknown,
  path: readonly (string | number)[],
  parameterTypes: ReadonlyMap<string, RecipeParameterType>,
  usedParameters: Set<string>,
  label: string
): { readonly ok: true; readonly hasReference: boolean } | { readonly ok: false; readonly message: string } {
  if (isRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, "$parameter")) {
      if (!hasExactKeys(value, ["$parameter"]) || typeof value.$parameter !== "string") {
        return { ok: false, message: `${label} contains a malformed parameter reference at ${formatPath(path)}.` };
      }
      const name = value.$parameter;
      const type = parameterTypes.get(name);
      if (!type) {
        return { ok: false, message: `${label} references unknown parameter “${name}”.` };
      }
      const allowed = placeholderPathKind(stepKind, path);
      if (!allowed) {
        return { ok: false, message: `${label} cannot place parameter “${name}” at ${formatPath(path)}.` };
      }
      if (!parameterTypeFitsSlot(type, allowed)) {
        return {
          ok: false,
          message: `${label} parameter “${name}” of type ${type} does not fit ${formatPath(path)}.`
        };
      }
      usedParameters.add(name);
      return { ok: true, hasReference: true };
    }
    let hasReference = false;
    for (const [key, nested] of Object.entries(value)) {
      if (key === "$parameter") {
        return { ok: false, message: `${label} contains a malformed parameter reference at ${formatPath(path)}.` };
      }
      const result = scanStepParameters(stepKind, nested, [...path, key], parameterTypes, usedParameters, label);
      if (!result.ok) return result;
      hasReference ||= result.hasReference;
    }
    return { ok: true, hasReference };
  }
  if (Array.isArray(value)) {
    let hasReference = false;
    for (const [index, nested] of value.entries()) {
      const result = scanStepParameters(stepKind, nested, [...path, index], parameterTypes, usedParameters, label);
      if (!result.ok) return result;
      hasReference ||= result.hasReference;
    }
    return { ok: true, hasReference };
  }
  return { ok: true, hasReference: false };
}

type PlaceholderSlot = "integer" | "numeric" | "stringish" | "any";

function placeholderPathKind(stepKind: string, path: readonly (string | number)[]): PlaceholderSlot | undefined {
  if (path.length === 0) return undefined;
  const last = path.at(-1);
  const parent = path.at(-2);
  if (typeof last === "string") {
    if (stepKind === "fillMissingValues" && path.length === 1 && last === "replacement") return undefined;
    if (
      stepKind === "formula" &&
      last === "value" &&
      (path.length === 1 || (path.length === 3 && path[0] === "terms"))
    ) {
      return "numeric";
    }
    if (INTEGER_ONLY_KEYS.has(last)) return "integer";
    if (NUMERIC_KEYS.has(last)) return "numeric";
    if (STRING_VALUE_KEYS.has(last)) return "stringish";
    if (ANY_VALUE_KEYS.has(last)) return "any";
    return undefined;
  }
  if (typeof last === "number" && parent === THRESHOLD_ARRAY_KEY) {
    return stepKind === "binColumn" ? "numeric" : undefined;
  }
  return undefined;
}

function parameterTypeFitsSlot(type: RecipeParameterType, slot: PlaceholderSlot): boolean {
  if (slot === "any") return true;
  if (slot === "integer") return type === "integer";
  if (slot === "numeric") return type === "integer" || type === "number";
  return type === "string" || type === "date" || type === "datetime";
}

function formatPath(path: readonly (string | number)[]): string {
  return path.length === 0 ? "params" : `params.${path.map(String).join(".")}`;
}

function sampleRecipeSteps(
  steps: readonly unknown[],
  parameterTypes: ReadonlyMap<string, RecipeParameterType>
): unknown[] {
  return steps.map((step) => {
    if (!isRecord(step) || typeof step.kind !== "string" || !isRecord(step.params)) return step;
    return {
      id: step.id,
      kind: step.kind,
      params: sampleRecipeValue(step.params, [], step.kind, step.params, parameterTypes)
    };
  });
}

function sampleRecipeValue(
  value: unknown,
  path: readonly (string | number)[],
  stepKind: string,
  stepParams: Readonly<Record<string, unknown>>,
  parameterTypes: ReadonlyMap<string, RecipeParameterType>
): unknown {
  if (isRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, "$parameter")) {
      const name = value.$parameter;
      const type = typeof name === "string" ? parameterTypes.get(name) : undefined;
      if (!type) throw new TypeError("A recipe parameter reference could not be sampled.");
      return sampleParameterValue(type, path, stepKind, stepParams);
    }
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = sampleRecipeValue(nested, [...path, key], stepKind, stepParams, parameterTypes);
    }
    return result;
  }
  if (Array.isArray(value)) {
    if (stepKind === "binColumn" && path.length === 1 && path[0] === "thresholds") {
      return sampleThresholdValues(value, stepKind, stepParams, parameterTypes);
    }
    return value.map((nested, index) =>
      sampleRecipeValue(nested, [...path, index], stepKind, stepParams, parameterTypes)
    );
  }
  return value;
}

function sampleThresholdValues(
  thresholds: readonly unknown[],
  stepKind: string,
  stepParams: Readonly<Record<string, unknown>>,
  parameterTypes: ReadonlyMap<string, RecipeParameterType>
): unknown[] {
  const fixed = thresholds.map((entry) => (typeof entry === "number" && Number.isFinite(entry) ? entry : undefined));
  const result = thresholds.map((entry) => entry);
  let index = 0;
  while (index < result.length) {
    if (isRecord(result[index]) && Object.prototype.hasOwnProperty.call(result[index], "$parameter")) {
      const runStart = index;
      while (
        index < result.length &&
        isRecord(result[index]) &&
        Object.prototype.hasOwnProperty.call(result[index], "$parameter")
      ) {
        index += 1;
      }
      const count = index - runStart;
      const previous = runStart > 0 ? fixed[runStart - 1] : undefined;
      const next = index < result.length ? fixed[index] : undefined;
      for (let offset = 0; offset < count; offset += 1) {
        const value =
          previous !== undefined && next !== undefined && previous < next
            ? previous + ((next - previous) * (offset + 1)) / (count + 1)
            : previous !== undefined
              ? previous + offset + 1
              : next !== undefined
                ? next - (count - offset)
                : offset + 1;
        result[runStart + offset] = { $sampleThreshold: value };
      }
      continue;
    }
    index += 1;
  }
  return result.map((entry, position) => {
    if (isRecord(entry) && typeof entry.$sampleThreshold === "number") return entry.$sampleThreshold;
    return sampleRecipeValue(entry, ["thresholds", position], stepKind, stepParams, parameterTypes);
  });
}

function sampleParameterValue(
  type: RecipeParameterType,
  path: readonly (string | number)[],
  stepKind: string,
  stepParams: Readonly<Record<string, unknown>>
): RecipeParameterValue {
  const last = path.at(-1);
  if (stepKind === "extractRegexGroup" && path.length === 1 && last === "pattern" && type === "string") {
    return "(x)(x)(x)(x)(x)(x)(x)(x)(x)";
  }
  if (
    stepKind === "fillMissingValues" &&
    path.length === 2 &&
    path[0] === "replacement" &&
    last === "value" &&
    type === "string" &&
    isRecord(stepParams.replacement)
  ) {
    switch (stepParams.replacement.kind) {
      case "integer":
      case "float":
      case "decimal":
        return "1";
      case "date":
        return "2000-01-01";
      case "datetime":
        return "2000-01-01T00:00:00Z";
      default:
        return "x";
    }
  }
  switch (type) {
    case "integer":
      if (last === "binCount") return 2;
      if (last === "group") return 0;
      return 1;
    case "number":
      return 1;
    case "boolean":
      return true;
    case "date":
      return "2000-01-01";
    case "datetime":
      return "2000-01-01T00:00:00Z";
    default:
      return "x";
  }
}

function isParameterReference(value: unknown): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, "$parameter");
}

function substituteRecipeParameters(value: unknown, values: ReadonlyMap<string, RecipeParameterValue>): unknown {
  if (isRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, "$parameter") && hasExactKeys(value, ["$parameter"])) {
      const name = value.$parameter;
      if (typeof name !== "string" || !values.has(name)) {
        throw new Error("A recipe parameter reference could not be bound.");
      }
      return values.get(name);
    }
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = substituteRecipeParameters(nested, values);
    }
    return result;
  }
  if (Array.isArray(value)) return value.map((nested) => substituteRecipeParameters(nested, values));
  return value;
}

function isValidRecipeDate(value: string): boolean {
  const match = DATE_TEXT.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

function isValidRecipeDatetime(value: string): boolean {
  const match = DATETIME_TEXT.exec(value);
  if (!match) return false;
  if (!isValidRecipeDate(`${match[1]}-${match[2]}-${match[3]}`)) return false;
  const hours = Number(match[4]);
  const minutes = Number(match[5]);
  const seconds = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHours = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinutes = match[10] === undefined ? 0 : Number(match[10]);
  return hours <= 23 && minutes <= 59 && seconds <= 59 && offsetHours <= 23 && offsetMinutes <= 59;
}
