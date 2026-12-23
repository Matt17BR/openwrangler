import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compileFromFile } from "json-schema-to-typescript";
import prettier from "prettier";
import { canonicalOperationCatalog, canonicalOperationEnums } from "./operation-catalog.mjs";

const root = resolve(import.meta.dirname, "..");
const schemaPath = resolve(root, "protocol", "openwrangler.v5.schema.json");
const protocolOutputPath = resolve(root, "src", "shared", "protocol.generated.ts");
const catalogOutputPath = resolve(root, "src", "shared", "operationCatalog.generated.ts");
const parameterSpecsOutputPath = resolve(root, "src", "shared", "operationParameterSpecs.generated.ts");
const pythonCatalogOutputPath = resolve(root, "python", "openwrangler_runtime", "operation_catalog_generated.py");
const rCatalogOutputPath = resolve(root, "r", "openwrangler_runtime", "operation_catalog_generated.R");
const protocolLimitsOutputPath = resolve(root, "src", "shared", "protocolLimits.generated.ts");
const pythonProtocolLimitsOutputPath = resolve(root, "python", "openwrangler_runtime", "protocol_limits_generated.py");
const schema = JSON.parse(await readFile(schemaPath, "utf8"));
const operationCatalog = canonicalOperationCatalog(schema);
const operationEnums = canonicalOperationEnums(schema);
const protocolLimits = canonicalProtocolLimits(schema);
const columnTypes = canonicalStringEnum(schema, "ColumnType");
const typedCellKinds = canonicalStringEnum(schema, "TypedCellKind");
const rLibraries = canonicalStringEnum(schema, "RLibrary");
const requestShapes = canonicalTaggedUnionShapes(schema, {
  unionName: "OpenWranglerRequest",
  variantLabel: "Request",
  repeatedClosedObjectBases: new Map([["PageRequest", "SessionRequestBase"]])
});
const responseShapes = canonicalTaggedUnionShapes(schema, {
  unionName: "OpenWranglerResponse",
  variantLabel: "Response"
});
const rRequestShapes = canonicalTaggedUnionShapes(schema, {
  unionName: "RRuntimeRequest",
  variantLabel: "R runtime request"
});
const rResponseShapes = canonicalTaggedUnionShapes(schema, {
  unionName: "RRuntimeResponse",
  variantLabel: "R runtime response"
});
const prettierConfig = (await prettier.resolveConfig(catalogOutputPath)) ?? {};
const protocolTypesOutput = await compileFromFile(schemaPath, {
  bannerComment: "/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */",
  style: {
    bracketSpacing: true,
    printWidth: 120,
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    trailingComma: "none",
    useTabs: false
  },
  unreachableDefinitions: true
});
const primitiveValueDomainsOutput = await prettier.format(
  `export const columnTypes = Object.freeze(${JSON.stringify(columnTypes)}) satisfies readonly ColumnType[];
export const typedCellKinds = Object.freeze(${JSON.stringify(typedCellKinds)}) satisfies readonly TypedCellKind[];
export const rLibraries = Object.freeze(${JSON.stringify(rLibraries)}) satisfies readonly RLibrary[];
`,
  {
    ...prettierConfig,
    parser: "typescript"
  }
);
const requestShapesOutput = await prettier.format(
  renderTypeScriptTaggedUnionShapes("OpenWranglerRequest", "openWranglerRequestShapes", requestShapes),
  {
    ...prettierConfig,
    parser: "typescript"
  }
);
const responseShapesOutput = await prettier.format(
  renderTypeScriptTaggedUnionShapes("OpenWranglerResponse", "openWranglerResponseShapes", responseShapes),
  {
    ...prettierConfig,
    parser: "typescript"
  }
);
const rRequestShapesOutput = await prettier.format(
  renderTypeScriptTaggedUnionShapes("RRuntimeRequest", "rRuntimeRequestShapes", rRequestShapes),
  {
    ...prettierConfig,
    parser: "typescript"
  }
);
const rResponseShapesOutput = await prettier.format(
  renderTypeScriptTaggedUnionShapes("RRuntimeResponse", "rRuntimeResponseShapes", rResponseShapes),
  {
    ...prettierConfig,
    parser: "typescript"
  }
);
const protocolOutput = `${protocolTypesOutput.trimEnd()}\n\n${primitiveValueDomainsOutput.trimEnd()}\n\n${requestShapesOutput.trimEnd()}\n\n${responseShapesOutput.trimEnd()}\n\n${rRequestShapesOutput.trimEnd()}\n\n${rResponseShapesOutput}`;
const catalogOutput = await prettier.format(renderTypeScriptCatalog(operationCatalog, operationEnums), {
  ...prettierConfig,
  parser: "typescript"
});
const parameterSpecsOutput = await prettier.format(renderTypeScriptParameterSpecs(operationCatalog), {
  ...prettierConfig,
  parser: "typescript"
});
const pythonCatalogOutput = renderPythonCatalog(operationCatalog, operationEnums);
const rCatalogOutput = renderRCatalog(operationCatalog, operationEnums);
const protocolLimitsOutput = renderTypeScriptProtocolLimits(protocolLimits);
const pythonProtocolLimitsOutput = renderPythonProtocolLimits(protocolLimits);

const outputs = [
  [protocolOutputPath, protocolOutput, "protocol types"],
  [catalogOutputPath, catalogOutput, "operation catalog types"],
  [parameterSpecsOutputPath, parameterSpecsOutput, "operation parameter specs"],
  [pythonCatalogOutputPath, pythonCatalogOutput, "Python operation catalog"],
  [rCatalogOutputPath, rCatalogOutput, "R operation catalog"],
  [protocolLimitsOutputPath, protocolLimitsOutput, "protocol limits"],
  [pythonProtocolLimitsOutputPath, pythonProtocolLimitsOutput, "Python protocol limits"]
];

if (process.argv.includes("--check")) {
  const stale = [];
  for (const [outputPath, output, label] of outputs) {
    const existing = await readFile(outputPath, "utf8").catch(() => "");
    if (existing !== output) stale.push(label);
  }
  if (stale.length > 0) {
    throw new Error(`Generated ${stale.join(", ")} stale. Run npm run generate:protocol.`);
  }
} else {
  await Promise.all(outputs.map(([outputPath, output]) => writeFile(outputPath, output, "utf8")));
}

function renderTypeScriptCatalog(catalog, enums) {
  const groups = [...new Set(catalog.map((entry) => entry.group))];
  const definitions = catalog
    .map(
      (entry) => `Object.freeze({
  kind: ${JSON.stringify(entry.kind)},
  title: ${JSON.stringify(entry.title)},
  description: ${JSON.stringify(entry.description)},
  group: ${JSON.stringify(entry.group)},
  icon: ${JSON.stringify(entry.icon)},
  required: Object.freeze(${JSON.stringify(entry.required)}),
  optional: Object.freeze(${JSON.stringify(entry.optional)}),
  referenceFields: Object.freeze(${JSON.stringify(entry.referenceFields)}),
  referenceListFields: Object.freeze(${JSON.stringify(entry.referenceListFields)}),
  columnTypes: Object.freeze(${JSON.stringify(entry.columnTypes)}) as readonly ColumnType[]
})`
    )
    .join(",");
  const operationColumnTypes = Object.entries(
    Object.fromEntries(catalog.map((entry) => [entry.kind, entry.columnTypes]))
  ).filter(([, types]) => types.length > 0);
  return `/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */
import type { ColumnType, OperationKind } from "./protocol.generated";

export type OperationGroup = ${groups.map(JSON.stringify).join(" | ")};

export interface OperationCatalogItem {
  readonly kind: OperationKind;
  readonly title: string;
  readonly description: string;
  readonly group: OperationGroup;
  readonly icon: string;
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly referenceFields: readonly string[];
  readonly referenceListFields: readonly string[];
  readonly columnTypes: readonly ColumnType[];
}

export const operationGroups = Object.freeze(${JSON.stringify(groups)}) satisfies readonly OperationGroup[];

export const formulaOperators = Object.freeze(${JSON.stringify(enums.formulaOperators)}) as readonly string[];
export const predicateOperators = Object.freeze(${JSON.stringify(enums.predicateOperators)}) as readonly string[];
export const aggregationOperators = Object.freeze(${JSON.stringify(enums.aggregationOperators)}) as readonly string[];

export const operationColumnTypes: Readonly<Partial<Record<OperationKind, readonly ColumnType[]>>> = Object.freeze({
${operationColumnTypes
  .map(([kind, types]) => `  ${JSON.stringify(kind)}: Object.freeze(${JSON.stringify(types)}) as readonly ColumnType[]`)
  .join(",\n")}
});

export const aggregationColumnTypes: Readonly<Record<string, readonly ColumnType[]>> = Object.freeze({
${Object.entries(enums.aggregationColumnTypes)
  .map(([kind, types]) => `  ${JSON.stringify(kind)}: Object.freeze(${JSON.stringify(types)}) as readonly ColumnType[]`)
  .join(",\n")}
});

export const operationCatalog: readonly OperationCatalogItem[] = Object.freeze([${definitions}]);

export const operationKinds = Object.freeze(operationCatalog.map(({ kind }) => kind)) as readonly OperationKind[];
`;
}

function renderTypeScriptParameterSpecs(catalog) {
  return `/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */
import type { OperationKind } from "./protocol.generated";

export type OperationParameterKind =
  | "columnReference"
  | "columnReferenceList"
  | "array"
  | "enum"
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "object";

export interface OperationParameterSpec {
  readonly name: string;
  readonly required: boolean;
  readonly kind: OperationParameterKind;
  readonly values?: readonly string[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
}

export const operationParameterSpecs: Readonly<
  Record<OperationKind, readonly OperationParameterSpec[]>
> = Object.freeze({
${catalog
  .map(
    (entry) =>
      `  ${JSON.stringify(entry.kind)}: Object.freeze([${entry.parameterSpecs
        .map(renderTypeScriptParameterSpec)
        .join(",")}])`
  )
  .join(",\n")}
});
`;
}

function renderTypeScriptParameterSpec(spec) {
  const fields = [
    `name: ${JSON.stringify(spec.name)}`,
    `required: ${spec.required ? "true" : "false"}`,
    `kind: ${JSON.stringify(spec.kind)}`
  ];
  if (spec.enum !== undefined) fields.push(`values: Object.freeze(${JSON.stringify(spec.enum)})`);
  for (const key of ["minItems", "maxItems"]) {
    if (spec[key] !== undefined) fields.push(`${key}: ${spec[key]}`);
  }
  if (spec.uniqueItems === true) fields.push("uniqueItems: true");
  for (const key of ["minimum", "maximum", "minLength", "maxLength"]) {
    if (spec[key] !== undefined) fields.push(`${key}: ${spec[key]}`);
  }
  return `Object.freeze({${fields.join(", ")}})`;
}

function renderPythonCatalog(catalog, enums) {
  const definitions = catalog
    .map((entry) => {
      const specs = entry.parameterSpecs.map((spec) => renderPythonParameterSpec(spec)).join("\n");
      return `    OperationDefinition(
        kind=${pythonString(entry.kind)},
        title=${pythonString(entry.title)},
        description=${pythonString(entry.description)},
        group=${pythonString(entry.group)},
        icon=${pythonString(entry.icon)},
        required=${pythonTuple(entry.required)},
        optional=${pythonTuple(entry.optional)},
        reference_fields=${pythonTuple(entry.referenceFields)},
        reference_list_fields=${pythonTuple(entry.referenceListFields)},
        column_types=${pythonTuple(entry.columnTypes)},
        parameter_specs=(
${specs}
        ),
    ),`;
    })
    .join("\n");
  return `# Generated from protocol/openwrangler.v5.schema.json. Do not edit.
# ruff: noqa: E501
# fmt: off
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class OperationParameterDefinition:
    name: str
    required: bool
    kind: str
    values: tuple[str, ...] = ()
    min_items: int | None = None
    max_items: int | None = None
    unique_items: bool = False
    minimum: float | None = None
    maximum: float | None = None
    min_length: int | None = None
    max_length: int | None = None


@dataclass(frozen=True)
class OperationDefinition:
    kind: str
    title: str
    description: str
    group: str
    icon: str
    required: tuple[str, ...]
    optional: tuple[str, ...] = ()
    reference_fields: tuple[str, ...] = ()
    reference_list_fields: tuple[str, ...] = ()
    column_types: tuple[str, ...] = ()
    parameter_specs: tuple[OperationParameterDefinition, ...] = ()


FORMULA_OPERATORS: frozenset[str] = frozenset(${pythonStringList(enums.formulaOperators)})
PREDICATE_OPERATORS: frozenset[str] = frozenset(${pythonStringList(enums.predicateOperators)})
AGGREGATION_OPERATORS: frozenset[str] = frozenset(${pythonStringList(enums.aggregationOperators)})
OPERATION_COLUMN_TYPES: dict[str, tuple[str, ...]] = {
${catalog
  .filter((entry) => entry.columnTypes.length > 0)
  .map((entry) => `    ${pythonString(entry.kind)}: ${pythonTuple(entry.columnTypes)},`)
  .join("\n")}
}
AGGREGATION_COLUMN_TYPES: dict[str, tuple[str, ...]] = {
${Object.entries(enums.aggregationColumnTypes)
  .map(([kind, types]) => `    ${pythonString(kind)}: ${pythonTuple(types)},`)
  .join("\n")}
}


OPERATION_DEFINITIONS: tuple[OperationDefinition, ...] = (
${definitions}
)
# fmt: on
`;
}

function renderPythonParameterSpec(spec) {
  const fields = [
    `name=${pythonString(spec.name)}`,
    `required=${spec.required ? "True" : "False"}`,
    `kind=${pythonString(spec.kind)}`
  ];
  if (spec.enum !== undefined) fields.push(`values=${pythonTuple(spec.enum)}`);
  if (spec.minItems !== undefined) fields.push(`min_items=${spec.minItems}`);
  if (spec.maxItems !== undefined) fields.push(`max_items=${spec.maxItems}`);
  if (spec.uniqueItems === true) fields.push("unique_items=True");
  if (spec.minimum !== undefined) fields.push(`minimum=${spec.minimum}`);
  if (spec.maximum !== undefined) fields.push(`maximum=${spec.maximum}`);
  if (spec.minLength !== undefined) fields.push(`min_length=${spec.minLength}`);
  if (spec.maxLength !== undefined) fields.push(`max_length=${spec.maxLength}`);
  return `            OperationParameterDefinition(${fields.join(", ")}),`;
}

function pythonStringList(values) {
  if (values.length === 0) return "()";
  return `(${values.map(pythonString).join(", ")}${values.length === 1 ? "," : ""})`;
}

function renderRCatalog(catalog, enums) {
  const definitions = catalog
    .map(
      (entry) => `    ${rString(entry.kind)} = list(
      kind = ${rString(entry.kind)},
      title = ${rString(entry.title)},
      description = ${rString(entry.description)},
      group = ${rString(entry.group)},
      icon = ${rString(entry.icon)},
      required = ${rCharacterVector(entry.required)},
      optional = ${rCharacterVector(entry.optional)},
      referenceFields = ${rCharacterVector(entry.referenceFields)},
      referenceListFields = ${rCharacterVector(entry.referenceListFields)},
      columnTypes = ${rCharacterVector(entry.columnTypes)},
      parameterSpecs = list(
${entry.parameterSpecs.map((spec) => `        ${rString(spec.name)} = ${rParameterSpec(spec)}`).join(",\n")}
      )
    )`
    )
    .join(",\n");
  const columnTypeEntries = catalog
    .filter((entry) => entry.columnTypes.length > 0)
    .map((entry) => `    ${rString(entry.kind)} = ${rCharacterVector(entry.columnTypes)}`)
    .join(",\n");
  const aggregationTypeEntries = Object.entries(enums.aggregationColumnTypes)
    .map(([kind, types]) => `    ${rString(kind)} = ${rCharacterVector(types)}`)
    .join(",\n");
  return `# Generated from protocol/openwrangler.v5.schema.json. Do not edit.
openwrangler_r_operation_catalog_attach <- function(envir) {
  catalog <- list(
${definitions}
  )
  envir$openwrangler_operation_catalog <- catalog
  envir$openwrangler_operation_kinds <- names(catalog)
  envir$openwrangler_formula_operators <- ${rCharacterVector(enums.formulaOperators)}
  envir$openwrangler_predicate_operators <- ${rCharacterVector(enums.predicateOperators)}
  envir$openwrangler_aggregation_operators <- ${rCharacterVector(enums.aggregationOperators)}
  envir$openwrangler_operation_column_types <- list(
${columnTypeEntries}
  )
  envir$openwrangler_aggregation_column_types <- list(
${aggregationTypeEntries}
  )
  invisible(catalog)
}
`;
}

function rParameterSpec(spec) {
  const fields = [
    `name = ${rString(spec.name)}`,
    `required = ${spec.required ? "TRUE" : "FALSE"}`,
    `kind = ${rString(spec.kind)}`
  ];
  fields.push(`values = ${rCharacterVector(spec.enum ?? [])}`);
  if (spec.minItems !== undefined) fields.push(`minItems = ${spec.minItems}L`);
  if (spec.maxItems !== undefined) fields.push(`maxItems = ${spec.maxItems}L`);
  fields.push(`uniqueItems = ${spec.uniqueItems === true ? "TRUE" : "FALSE"}`);
  if (spec.minimum !== undefined) fields.push(`minimum = ${spec.minimum}`);
  if (spec.maximum !== undefined) fields.push(`maximum = ${spec.maximum}`);
  if (spec.minLength !== undefined) fields.push(`minLength = ${spec.minLength}L`);
  if (spec.maxLength !== undefined) fields.push(`maxLength = ${spec.maxLength}L`);
  return `list(${fields.join(", ")})`;
}

function rString(value) {
  return JSON.stringify(value);
}

function rCharacterVector(values) {
  if (values.length === 0) return "character()";
  return `c(${values.map(rString).join(", ")})`;
}

function canonicalStringEnum(value, definitionName) {
  const definition = value?.definitions?.[definitionName];
  const values = definition?.enum;
  if (
    definition === null ||
    typeof definition !== "object" ||
    Array.isArray(definition) ||
    definition.type !== "string" ||
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((entry) => typeof entry !== "string" || entry.length === 0) ||
    new Set(values).size !== values.length
  ) {
    throw new Error(`Canonical ${definitionName} string enum is missing or invalid.`);
  }
  return Object.freeze([...values]);
}

function canonicalTaggedUnionShapes(value, { unionName, variantLabel, repeatedClosedObjectBases = new Map() }) {
  const definitions = value?.definitions;
  const variants = definitions?.[unionName]?.oneOf;
  if (
    definitions === null ||
    typeof definitions !== "object" ||
    Array.isArray(definitions) ||
    !Array.isArray(variants) ||
    variants.length === 0
  ) {
    throw new Error(`Canonical ${variantLabel.toLowerCase()} variants are missing or invalid.`);
  }

  const kinds = new Set();
  const mappedDefinitions = new Set();
  const shapes = variants.map((variant) => {
    const reference = variant?.$ref;
    const definitionName = referencedDefinitionName(variant);
    const definition =
      definitionName !== undefined && Object.prototype.hasOwnProperty.call(definitions, definitionName)
        ? definitions[definitionName]
        : undefined;
    const mappedBase = definitionName === undefined ? undefined : repeatedClosedObjectBases.get(definitionName);
    const closedDefinition =
      mappedBase === undefined
        ? definition
        : repeatedClosedObjectDefinition(definitions, definitionName, definition, mappedBase, variantLabel);
    if (mappedBase !== undefined) mappedDefinitions.add(definitionName);

    const properties = closedDefinition?.properties;
    const required = closedDefinition?.required;
    if (
      closedDefinition === null ||
      typeof closedDefinition !== "object" ||
      Array.isArray(closedDefinition) ||
      closedDefinition.type !== "object" ||
      closedDefinition.additionalProperties !== false ||
      properties === null ||
      typeof properties !== "object" ||
      Array.isArray(properties) ||
      !Array.isArray(required)
    ) {
      throw new Error(
        `${variantLabel} variant ${reference ?? "<unknown>"} is not a supported closed object definition.`
      );
    }

    const propertyKeys = Object.keys(properties);
    const requiredKeys = new Set(required);
    const kindSchema = properties.kind;
    const kind = kindSchema?.const;
    if (
      propertyKeys.length === 0 ||
      propertyKeys.some((key) => key.length === 0) ||
      required.length === 0 ||
      required.some((key) => typeof key !== "string" || key.length === 0 || !propertyKeys.includes(key)) ||
      requiredKeys.size !== required.length ||
      !requiredKeys.has("kind") ||
      kindSchema === null ||
      typeof kindSchema !== "object" ||
      Array.isArray(kindSchema) ||
      Object.keys(kindSchema).length !== 1 ||
      typeof kind !== "string" ||
      kind.length === 0 ||
      kinds.has(kind)
    ) {
      throw new Error(`${variantLabel} variant ${reference} has invalid keys or a non-unique required string kind.`);
    }
    kinds.add(kind);

    return Object.freeze({
      kind,
      required: Object.freeze([...required]),
      optional: Object.freeze(propertyKeys.filter((key) => !requiredKeys.has(key)))
    });
  });
  if ([...repeatedClosedObjectBases.keys()].some((definitionName) => !mappedDefinitions.has(definitionName))) {
    throw new Error(`${variantLabel} repeated closed-object mapping does not match the canonical union.`);
  }
  return Object.freeze(shapes);
}

function referencedDefinitionName(value) {
  const reference = value?.$ref;
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    typeof reference !== "string"
  ) {
    return undefined;
  }
  return /^#\/definitions\/([A-Za-z][A-Za-z0-9]*)$/u.exec(reference)?.[1];
}

function repeatedClosedObjectDefinition(definitions, definitionName, definition, baseName, variantLabel) {
  const allOf = definition?.allOf;
  const baseDefinition = definitions[baseName];
  const closedDefinition = Array.isArray(allOf) ? allOf[1] : undefined;
  const baseProperties = baseDefinition?.properties;
  const baseRequired = baseDefinition?.required;
  const closedProperties = closedDefinition?.properties;
  const closedRequired = closedDefinition?.required;
  if (
    definition === null ||
    typeof definition !== "object" ||
    Array.isArray(definition) ||
    Object.keys(definition).length !== 1 ||
    !Array.isArray(allOf) ||
    allOf.length !== 2 ||
    referencedDefinitionName(allOf[0]) !== baseName ||
    baseDefinition === null ||
    typeof baseDefinition !== "object" ||
    Array.isArray(baseDefinition) ||
    Object.keys(baseDefinition).some((key) => !["type", "required", "properties"].includes(key)) ||
    baseDefinition.type !== "object" ||
    Object.prototype.hasOwnProperty.call(baseDefinition, "additionalProperties") ||
    baseProperties === null ||
    typeof baseProperties !== "object" ||
    Array.isArray(baseProperties) ||
    !Array.isArray(baseRequired) ||
    closedDefinition === null ||
    typeof closedDefinition !== "object" ||
    Array.isArray(closedDefinition) ||
    closedDefinition.type !== "object" ||
    closedDefinition.additionalProperties !== false ||
    closedProperties === null ||
    typeof closedProperties !== "object" ||
    Array.isArray(closedProperties) ||
    !Array.isArray(closedRequired)
  ) {
    throw new Error(`${variantLabel} variant ${definitionName} is not a strict repeated closed-object allOf.`);
  }

  const basePropertyKeys = Object.keys(baseProperties);
  const baseRequiredKeys = new Set(baseRequired);
  const closedRequiredKeys = new Set(closedRequired);
  if (
    basePropertyKeys.length === 0 ||
    basePropertyKeys.some((key) => key.length === 0) ||
    baseRequired.length === 0 ||
    baseRequired.some(
      (key) => typeof key !== "string" || key.length === 0 || !Object.prototype.hasOwnProperty.call(baseProperties, key)
    ) ||
    baseRequiredKeys.size !== baseRequired.length ||
    basePropertyKeys.some(
      (key) =>
        !Object.prototype.hasOwnProperty.call(closedProperties, key) ||
        JSON.stringify(closedProperties[key]) !== JSON.stringify(baseProperties[key])
    ) ||
    baseRequired.some((key) => !closedRequiredKeys.has(key))
  ) {
    throw new Error(`${variantLabel} variant ${definitionName} does not repeat its mapped base exactly.`);
  }
  return closedDefinition;
}

function renderTypeScriptTaggedUnionShapes(typeName, valueName, shapes) {
  const definitions = shapes
    .map(
      (shape) => `Object.freeze({
  kind: ${JSON.stringify(shape.kind)},
  required: Object.freeze(${JSON.stringify(shape.required)}),
  optional: Object.freeze(${JSON.stringify(shape.optional)})
})`
    )
    .join(",");
  return `export interface ${typeName}Shape {
  readonly kind: ${typeName}["kind"];
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

export const ${valueName} = Object.freeze([${definitions}]) satisfies readonly ${typeName}Shape[];
`;
}

function canonicalProtocolLimits(value) {
  const limits = value?.["x-openwrangler-limits"];
  const customCodeMaximum = value?.definitions?.CustomCodeParams?.properties?.code?.["x-openwrangler-utf8MaxBytes"];
  const formulaInteger = value?.definitions?.FormulaLiteral?.anyOf?.find((variant) => variant.type === "string");
  const names = [
    "pythonCustomCodeUtf8Bytes",
    "pythonRetainedPlanUtf8Bytes",
    "pythonGeneratedCodeUtf8Bytes",
    "formulaIntegerDigits",
    "formulaInputCharacters"
  ];
  if (
    limits === null ||
    typeof limits !== "object" ||
    names.some((name) => !Number.isSafeInteger(limits[name]) || limits[name] <= 0) ||
    customCodeMaximum !== limits.pythonCustomCodeUtf8Bytes ||
    formulaInteger?.maxLength !== limits.formulaIntegerDigits + 1 ||
    formulaInteger?.pattern !== `^(?:0|-?[1-9][0-9]{0,${limits.formulaIntegerDigits - 1}})(?![\\s\\S])`
  ) {
    throw new Error("Canonical protocol limits are missing, invalid, or inconsistent.");
  }
  return Object.freeze({
    customCode: limits.pythonCustomCodeUtf8Bytes,
    retainedPlan: limits.pythonRetainedPlanUtf8Bytes,
    generatedCode: limits.pythonGeneratedCodeUtf8Bytes,
    formulaIntegerDigits: limits.formulaIntegerDigits,
    formulaInputCharacters: limits.formulaInputCharacters
  });
}

function renderTypeScriptProtocolLimits(limits) {
  return `/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */
export const MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES = ${limits.customCode};
export const MAX_PYTHON_RETAINED_PLAN_UTF8_BYTES = ${limits.retainedPlan};
export const MAX_GENERATED_PYTHON_CODE_UTF8_BYTES = ${limits.generatedCode};
export const MAX_FORMULA_INTEGER_DIGITS = ${limits.formulaIntegerDigits};
export const MAX_FORMULA_INPUT_CHARACTERS = ${limits.formulaInputCharacters};
`;
}

function renderPythonProtocolLimits(limits) {
  return `# Generated from protocol/openwrangler.v5.schema.json. Do not edit.
MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES = ${limits.customCode}
MAX_PYTHON_RETAINED_PLAN_UTF8_BYTES = ${limits.retainedPlan}
MAX_GENERATED_PYTHON_CODE_UTF8_BYTES = ${limits.generatedCode}
MAX_FORMULA_INTEGER_DIGITS = ${limits.formulaIntegerDigits}
MAX_FORMULA_INPUT_CHARACTERS = ${limits.formulaInputCharacters}
`;
}

function pythonString(value) {
  return JSON.stringify(value);
}

function pythonTuple(values) {
  if (values.length === 0) return "()";
  const members = values.map(pythonString).join(", ");
  const tuple = `(${members}${values.length === 1 ? "," : ""})`;
  if (`        required=${tuple},`.length <= 120) return tuple;
  return `(\n${values.map((value) => `            ${pythonString(value)},`).join("\n")}\n        )`;
}
