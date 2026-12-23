export function canonicalOperationCatalog(schema) {
  const catalog = schema["x-openwrangler-operationCatalog"];
  const operationKinds = schema.definitions?.OperationKind?.enum;
  const transformSteps = schema.definitions?.TransformStep?.oneOf;
  const columnTypes = canonicalStringEnum(schema, "ColumnType");
  const operationColumnTypes = canonicalColumnTypeMap(
    schema["x-openwrangler-operationColumnTypes"],
    operationKinds,
    columnTypes,
    "x-openwrangler-operationColumnTypes"
  );
  if (!Array.isArray(catalog) || !Array.isArray(operationKinds) || !Array.isArray(transformSteps)) {
    throw new Error("The protocol schema must define its operation catalog, kinds, and transform-step union.");
  }
  if (catalog.length !== operationKinds.length || transformSteps.length !== operationKinds.length) {
    throw new Error("Operation catalog, OperationKind, and TransformStep must contain the same number of entries.");
  }

  const seenKinds = new Set();
  return catalog.map((entry, index) => {
    if (!isExactOperationCatalogEntry(entry)) {
      throw new Error(`Operation catalog entry ${index} must contain exact non-empty metadata fields.`);
    }
    const expectedKind = operationKinds[index];
    if (entry.kind !== expectedKind) {
      throw new Error(`Operation catalog entry ${index} must match OperationKind ${JSON.stringify(expectedKind)}.`);
    }
    if (seenKinds.has(entry.kind)) throw new Error(`Operation catalog kind ${JSON.stringify(entry.kind)} is repeated.`);
    seenKinds.add(entry.kind);

    const stepName = referenceName(transformSteps[index]?.$ref, `TransformStep entry ${index}`);
    const step = schema.definitions?.[stepName];
    const stepShape = step?.allOf?.find((part) => part?.properties?.kind?.const !== undefined);
    if (stepShape?.properties?.kind?.const !== entry.kind) {
      throw new Error(`${stepName} must bind operation kind ${JSON.stringify(entry.kind)}.`);
    }
    const paramsName = referenceName(stepShape?.properties?.params?.$ref, `${stepName}.params`);
    const params = schema.definitions?.[paramsName];
    if (!params || params.type !== "object" || params.additionalProperties !== false || !params.properties) {
      throw new Error(`${paramsName} must be an exact object schema.`);
    }
    const required = params.required ?? [];
    if (!Array.isArray(required) || !required.every((name) => typeof name === "string")) {
      throw new Error(`${paramsName}.required must be an array of strings.`);
    }
    if (new Set(required).size !== required.length) {
      throw new Error(`${paramsName}.required must not repeat a parameter.`);
    }
    const parameterNames = Object.keys(params.properties);
    if (!required.every((name) => parameterNames.includes(name))) {
      throw new Error(`${paramsName}.required contains a parameter absent from its properties.`);
    }
    const optional = parameterNames.filter((name) => !required.includes(name));
    const parameterSpecs = parameterNames.map((name) =>
      Object.freeze({
        name,
        required: required.includes(name),
        ...parameterSpec(schema, params.properties[name])
      })
    );
    return Object.freeze({
      ...entry,
      required: Object.freeze([...required]),
      optional: Object.freeze(optional),
      parameterSpecs: Object.freeze(parameterSpecs),
      referenceFields: Object.freeze(
        parameterSpecs.filter((spec) => spec.kind === "columnReference").map((spec) => spec.name)
      ),
      referenceListFields: Object.freeze(
        parameterSpecs.filter((spec) => spec.kind === "columnReferenceList").map((spec) => spec.name)
      ),
      columnTypes: Object.freeze([...(operationColumnTypes.get(entry.kind) ?? [])])
    });
  });
}

export function canonicalOperationEnums(schema) {
  const definitions = schema?.definitions;
  const columnTypes = canonicalStringEnum(schema, "ColumnType");
  const formulaOperators = canonicalStringEnum(schema, "FormulaOperator");
  const predicateOperators = definitions?.PredicateFilter?.properties?.operator?.enum;
  if (
    !Array.isArray(predicateOperators) ||
    predicateOperators.length === 0 ||
    predicateOperators.some((value) => typeof value !== "string" || value.length === 0) ||
    new Set(predicateOperators).size !== predicateOperators.length
  ) {
    throw new Error("Canonical predicate operators are missing or invalid.");
  }
  const aggregationOperators = definitions?.Aggregation?.properties?.operation?.enum;
  if (
    !Array.isArray(aggregationOperators) ||
    aggregationOperators.length === 0 ||
    aggregationOperators.some((value) => typeof value !== "string" || value.length === 0) ||
    new Set(aggregationOperators).size !== aggregationOperators.length
  ) {
    throw new Error("Canonical aggregation operators are missing or invalid.");
  }
  const aggregationColumnTypes = canonicalColumnTypeMap(
    schema["x-openwrangler-aggregationColumnTypes"],
    aggregationOperators,
    columnTypes,
    "x-openwrangler-aggregationColumnTypes"
  );
  return Object.freeze({
    columnTypes: Object.freeze(columnTypes),
    formulaOperators: Object.freeze(formulaOperators),
    predicateOperators: Object.freeze(predicateOperators),
    aggregationOperators: Object.freeze(aggregationOperators),
    aggregationColumnTypes: Object.freeze(
      Object.fromEntries([...aggregationColumnTypes].map(([kind, types]) => [kind, Object.freeze(types)]))
    )
  });
}

function canonicalStringEnum(schema, definitionName) {
  const definition = schema?.definitions?.[definitionName];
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
  return [...values];
}

function canonicalColumnTypeMap(value, allowedKeys, columnTypes, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object mapping operations to column types.`);
  }
  if (!Array.isArray(allowedKeys) || allowedKeys.length === 0) {
    throw new Error(`${label} has no canonical operations.`);
  }
  const knownColumns = new Set(columnTypes);
  const result = new Map();
  for (const [kind, types] of Object.entries(value)) {
    if (
      !allowedKeys.includes(kind) ||
      !Array.isArray(types) ||
      types.length === 0 ||
      types.some((type) => typeof type !== "string" || !knownColumns.has(type)) ||
      new Set(types).size !== types.length
    ) {
      throw new Error(`${label} entry ${JSON.stringify(kind)} is invalid.`);
    }
    result.set(kind, [...types]);
  }
  return result;
}

function parameterSpec(schema, raw) {
  const resolved = resolveSchema(schema, raw);
  if (isColumnReferenceSchema(schema, raw)) return { kind: "columnReference" };
  if (resolved?.type === "array" && isColumnReferenceSchema(schema, resolved.items)) {
    return { kind: "columnReferenceList", ...arrayBounds(resolved) };
  }
  if (Array.isArray(resolved?.enum)) {
    return {
      kind: "enum",
      enum: Object.freeze([...resolved.enum])
    };
  }
  const kind = resolved?.type;
  if (kind === "array") return { kind: "array", ...arrayBounds(resolved) };
  if (kind === "string" || kind === "integer" || kind === "number" || kind === "boolean") {
    return { kind, ...numberBounds(resolved) };
  }
  return { kind: "object" };
}

function arrayBounds(schema) {
  const result = {};
  if (Number.isSafeInteger(schema.minItems) && schema.minItems >= 0) result.minItems = schema.minItems;
  if (Number.isSafeInteger(schema.maxItems) && schema.maxItems >= 0) result.maxItems = schema.maxItems;
  if (schema.uniqueItems === true) result.uniqueItems = true;
  return result;
}

function numberBounds(schema) {
  const result = {};
  if (Number.isFinite(schema.minimum)) result.minimum = schema.minimum;
  if (Number.isFinite(schema.maximum)) result.maximum = schema.maximum;
  if (Number.isFinite(schema.minLength)) result.minLength = schema.minLength;
  if (Number.isFinite(schema.maxLength)) result.maxLength = schema.maxLength;
  return result;
}

function resolveSchema(schema, raw, seen = new Set()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw ?? {};
  if (typeof raw.$ref !== "string") return raw;
  const name = referenceName(raw.$ref, "schema reference");
  if (seen.has(name)) return {};
  seen.add(name);
  return resolveSchema(schema, schema.definitions?.[name], seen);
}

function isColumnReferenceSchema(schema, raw, seen = new Set()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (raw.$ref === "#/definitions/ColumnReference") return true;
  if (typeof raw.$ref === "string") {
    const name = referenceName(raw.$ref, "schema reference");
    if (seen.has(name)) return false;
    seen.add(name);
    return isColumnReferenceSchema(schema, schema.definitions?.[name], seen);
  }
  if (raw.type === "array") return false;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (
      Array.isArray(raw[key]) &&
      raw[key].some((candidate) => isColumnReferenceSchema(schema, candidate, new Set(seen)))
    ) {
      return true;
    }
  }
  return false;
}

function isExactOperationCatalogEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = Object.keys(value).sort();
  const expected = ["description", "group", "icon", "kind", "title"];
  return (
    JSON.stringify(fields) === JSON.stringify(expected) &&
    expected.every((field) => typeof value[field] === "string" && value[field].trim().length > 0)
  );
}

function referenceName(reference, label) {
  if (typeof reference !== "string" || !reference.startsWith("#/definitions/")) {
    throw new Error(`${label} must be a local definition reference.`);
  }
  return reference.slice("#/definitions/".length);
}
