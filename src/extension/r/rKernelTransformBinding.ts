import { Buffer } from "node:buffer";
import type {
  ByExampleProgram,
  ByExampleTransformStep,
  CeilNumberTransformStep,
  ColumnSchema,
  ExpressionNode,
  FillMissingReplacement,
  FloorNumberTransformStep,
  RoundNumberTransformStep,
  TransformStep
} from "../../shared/protocol";
import { isTransformStep } from "../../shared/protocolValidation";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import { LOOKUP_KEY_TYPES } from "../../shared/lookupColumns";
import { portablePivotLongerNameKey, validatePivotLongerOutputName } from "../../shared/pivotLonger";
import { pivotWiderKeyValue, portablePivotWiderNameKey, validatePivotWiderOutputName } from "../../shared/pivotWider";
import { R_FRAME_CONTRACT_LIMITS } from "./rFrameContract";
import {
  assertRKernelByExampleTransportStrings,
  assertRKernelCustomCodeTransportCode,
  type RKernelColumnReference,
  type RKernelFillMissingReplacement,
  type RKernelSortRule,
  type RKernelTransformStep
} from "../../shared/rRuntimeProtocol";
import {
  requireRTransformColumn as requireTransformColumn,
  resolveRTransformFilterModel as resolveTransformFilterModel,
  resolveRTransformSortRules as resolveTransformSortRules
} from "./rKernelViewContract";

const R_PRIVATE_ROW_ID_PREFIX = "__open_wrangler_internal_row_id_";
export type RTransformStepWithoutByExample = Exclude<TransformStep, { kind: "byExample" }>;

export type RRetainedByExampleStep = ByExampleTransformStep &
  Readonly<{
    params: ByExampleTransformStep["params"] &
      Readonly<{
        program: ByExampleProgram;
        warnings: string[];
        candidateCount: number;
      }>;
  }>;

export type RTransformStep = RTransformStepWithoutByExample | RRetainedByExampleStep;
export type RPreviewTransformStep = TransformStep;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function copyFillMissingReplacement(replacement: FillMissingReplacement): FillMissingReplacement {
  if (replacement.kind === "groupedStatistic" && !replacement.keys[0]) {
    throw new TypeError("Grouped fill requires at least one grouping column.");
  }
  if (replacement.kind === "directional" && !replacement.orderBy[0]) {
    throw new TypeError("Directional fill requires at least one ordering column.");
  }
  if (replacement.kind === "fallbackColumns" && !replacement.columns[0]) {
    throw new TypeError("Fill Missing Values requires at least one fallback column.");
  }
  return structuredClone(replacement);
}

function freezeFillMissingReplacement(
  replacement: FillMissingReplacement,
  inputSchema: readonly ColumnSchema[],
  targetColumnIds: ReadonlySet<string>
): RKernelFillMissingReplacement {
  const copied = copyFillMissingReplacement(replacement);
  if (copied.kind === "linearInterpolation") {
    const coordinate = requireTransformColumn(copied.coordinate, inputSchema, "Linear interpolation");
    if (targetColumnIds.has(coordinate.id)) {
      throw new TypeError("The fill target cannot also be the interpolation coordinate.");
    }
    return deepFreeze({
      kind: "linearInterpolation" as const,
      coordinate: { id: coordinate.id, name: coordinate.name },
      ...(copied.maxGap === undefined ? {} : { maxGap: copied.maxGap })
    });
  }
  if (copied.kind === "groupedStatistic") {
    const seen = new Set<string>();
    const keys = copied.keys.map((reference) => {
      const key = requireTransformColumn(reference, inputSchema, "Grouped fill");
      if (targetColumnIds.has(key.id)) throw new TypeError("The fill target cannot also be a grouping column.");
      if (seen.has(key.id)) throw new TypeError("Grouped fill repeats the same R column identity.");
      seen.add(key.id);
      return { id: key.id, name: key.name };
    });
    if (!keys[0]) throw new TypeError("Grouped fill requires at least one grouping column.");
    return deepFreeze({
      kind: "groupedStatistic" as const,
      statistic: copied.statistic,
      keys: keys as [RKernelColumnReference, ...RKernelColumnReference[]]
    });
  }
  if (copied.kind === "directional") {
    const orderBy = resolveTransformSortRules(copied.orderBy, inputSchema, "Directional fill");
    if (orderBy.length === 0) throw new TypeError("Directional fill requires at least one ordering column.");
    if (orderBy.some((rule) => targetColumnIds.has(rule.column.id))) {
      throw new TypeError("The fill target cannot also be a directional ordering column.");
    }
    return deepFreeze({
      kind: "directional" as const,
      direction: copied.direction,
      orderBy: [...orderBy] as [RKernelSortRule, ...RKernelSortRule[]],
      ...(copied.maxGap === undefined ? {} : { maxGap: copied.maxGap })
    });
  }
  return deepFreeze(copied);
}

const R_BY_EXAMPLE_NATIVE_RAW_TYPES = new Set<string>([
  "character",
  "factor",
  "ordered factor",
  "integer",
  "integer64",
  "double",
  "logical",
  "Date",
  "POSIXct",
  "difftime"
]);
const R_NON_MISSING_INTEGER_MINIMUM = -2_147_483_647;
const R_INTEGER_MAXIMUM = 2_147_483_647;
const R_BY_EXAMPLE_TEXT_TYPES = new Set<ByExampleSemanticType>(["string", "integer", "date", "null"]);
const R_BY_EXAMPLE_CONCAT_TYPES = new Set<ByExampleSemanticType>(["string", "integer", "date"]);
const R_BY_EXAMPLE_ARITHMETIC_TYPES = new Set<ByExampleSemanticType>(["integer", "float"]);

type ByExampleSemanticType = ColumnSchema["type"] | "null";

export function bindRByExampleStep(
  step: ByExampleTransformStep,
  inputSchema: readonly ColumnSchema[]
): ByExampleTransformStep {
  if (!isTransformStep(step) || step.kind !== "byExample") {
    throw new TypeError("Transform by Example parameters are malformed or exceed their bounded public contract.");
  }
  assertRKernelByExampleTransportStrings(step);
  if (inputSchema.length >= R_FRAME_CONTRACT_LIMITS.columns) {
    throw new TypeError("Transform by Example exceeds the R frame contract column limit.");
  }
  const selectedIds = new Set<string>();
  const sourceColumns = step.params.sourceColumns.map((reference) => {
    const column = requireTransformColumn(reference, inputSchema, "Transform by Example");
    if (selectedIds.has(column.id)) {
      throw new TypeError("Transform by Example cannot select the same R source column more than once.");
    }
    if (!R_BY_EXAMPLE_NATIVE_RAW_TYPES.has(column.rawType)) {
      throw new TypeError(
        `Transform by Example source ${JSON.stringify(column.name)} has unsupported R ${column.rawType} values.`
      );
    }
    selectedIds.add(column.id);
    return Object.freeze({ id: column.id, name: column.name });
  });
  if (sourceColumns.length === 0 || sourceColumns.length > 16) {
    throw new TypeError("Transform by Example requires between 1 and 16 R source columns.");
  }
  const firstSource = sourceColumns[0];
  if (!firstSource) throw new TypeError("Transform by Example requires at least one R source column.");
  const newColumn = step.params.newColumn;
  if (newColumn.length === 0 || Buffer.byteLength(newColumn, "utf8") > R_FRAME_CONTRACT_LIMITS.nameBytes) {
    throw new TypeError("The Transform by Example R output name is empty or exceeds the frame contract limit.");
  }
  if (newColumn.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
    throw new TypeError("The Transform by Example R output name uses Open Wrangler's reserved private namespace.");
  }
  if (inputSchema.some((column) => column.name === newColumn)) {
    throw new TypeError(`The R column name ${JSON.stringify(newColumn)} already exists.`);
  }
  const outputId = `c:step:${step.id}:0`;
  if (
    Buffer.byteLength(outputId, "utf8") > R_FRAME_CONTRACT_LIMITS.columnIdBytes ||
    inputSchema.some((column) => column.id === outputId)
  ) {
    throw new TypeError("The Transform by Example R output identity is invalid or already exists.");
  }

  const sourceById = new Map(
    sourceColumns.map((reference) => [
      reference.id,
      requireTransformColumn(reference, inputSchema, "Transform by Example")
    ])
  );
  const examples = step.params.examples.map((example) => {
    for (const input of example.inputs) assertRByExamplePortableScalar(input);
    assertRByExamplePortableScalar(example.output);
    return Object.freeze({ inputs: Object.freeze([...example.inputs]), output: example.output });
  });
  const firstExample = examples[0];
  const secondExample = examples[1];
  if (!firstExample || !secondExample) throw new TypeError("Transform by Example requires at least two examples.");
  const program =
    step.params.program === undefined
      ? undefined
      : bindRByExampleProgram(step.params.program, sourceById, selectedIds).program;
  return Object.freeze({
    id: step.id,
    kind: "byExample" as const,
    params: Object.freeze({
      sourceColumns: Object.freeze(sourceColumns) as ByExampleTransformStep["params"]["sourceColumns"],
      newColumn,
      examples: Object.freeze(examples) as ByExampleTransformStep["params"]["examples"],
      ...(program === undefined ? {} : { program }),
      ...(step.params.warnings === undefined ? {} : { warnings: Object.freeze([...step.params.warnings]) as string[] }),
      ...(step.params.candidateCount === undefined ? {} : { candidateCount: step.params.candidateCount })
    })
  });
}

export function bindRByExampleProgram(
  program: ByExampleProgram,
  sourceById: ReadonlyMap<string, ColumnSchema>,
  selectedIds: ReadonlySet<string>
): Readonly<{ program: ByExampleProgram; type: ByExampleSemanticType; rawType: string }> {
  if (program.kind === "column") {
    const column = sourceById.get(program.column.id);
    if (!column || column.name !== program.column.name || !selectedIds.has(column.id)) {
      throw new TypeError("The by-example program contains a stale column or one outside sourceColumns.");
    }
    return {
      program: Object.freeze({ kind: "column", column: Object.freeze({ id: column.id, name: column.name }) }),
      type: column.type,
      rawType: column.rawType
    };
  }
  if (program.kind === "literal") {
    const rawType = rByExampleLiteralRawType(program.value);
    const type: ByExampleSemanticType =
      program.value === null
        ? "null"
        : rawType === "character"
          ? "string"
          : rawType === "logical"
            ? "boolean"
            : rawType === "double"
              ? "float"
              : "integer";
    return { program: Object.freeze({ kind: "literal", value: program.value }), type, rawType };
  }
  if (program.kind === "concat") {
    const parts = program.parts.map((part) => bindRByExampleProgram(part, sourceById, selectedIds));
    if (parts.some((part) => !R_BY_EXAMPLE_CONCAT_TYPES.has(part.type))) {
      throw new TypeError("R by-example concat operands must be string, integer, or date values.");
    }
    const firstPart = parts[0];
    if (!firstPart) throw new TypeError("R by-example concat requires at least one part.");
    const copiedParts = Object.freeze([
      firstPart.program,
      ...parts.slice(1).map((part) => part.program)
    ]) as unknown as [ByExampleProgram, ...ByExampleProgram[]];
    return {
      program: Object.freeze({
        kind: "concat",
        parts: copiedParts
      }),
      type: "string",
      rawType: "character"
    };
  }
  if (program.kind === "arithmetic") {
    const left = bindRByExampleProgram(program.left, sourceById, selectedIds);
    const right = bindRByExampleProgram(program.right, sourceById, selectedIds);
    if (!R_BY_EXAMPLE_ARITHMETIC_TYPES.has(left.type) || !R_BY_EXAMPLE_ARITHMETIC_TYPES.has(right.type)) {
      throw new TypeError("R by-example arithmetic operands must be integer or float values.");
    }
    const rawType =
      program.operator === "divide" || left.rawType === "double" || right.rawType === "double" ? "double" : "integer64";
    return {
      program: Object.freeze({
        kind: "arithmetic",
        left: left.program,
        operator: program.operator,
        right: right.program
      }),
      type: rawType === "double" ? "float" : "integer",
      rawType
    };
  }

  const input = bindRByExampleProgram(program.input, sourceById, selectedIds);
  if (!R_BY_EXAMPLE_TEXT_TYPES.has(input.type)) {
    throw new TypeError(`R by-example ${program.kind} input must be a portable text-coercible value.`);
  }
  if (program.kind === "slice") {
    return {
      program: Object.freeze({
        kind: "slice",
        input: input.program,
        start: program.start,
        ...(program.stop === undefined ? {} : { stop: program.stop })
      }),
      type: "string",
      rawType: "character"
    };
  }
  if (program.kind === "split") {
    return {
      program: Object.freeze({
        kind: "split",
        input: input.program,
        delimiter: program.delimiter,
        index: program.index
      }),
      type: "string",
      rawType: "character"
    };
  }
  if (program.kind === "regexExtract") {
    return {
      program: Object.freeze({
        kind: "regexExtract",
        input: input.program,
        pattern: program.pattern,
        group: program.group
      }),
      type: "string",
      rawType: "character"
    };
  }
  if (program.kind === "regexReplace") {
    return {
      program: Object.freeze({
        kind: "regexReplace",
        input: input.program,
        pattern: program.pattern,
        replacement: program.replacement
      }),
      type: "string",
      rawType: "character"
    };
  }
  if (program.kind === "case") {
    return {
      program: Object.freeze({ kind: "case", style: program.style, input: input.program }),
      type: "string",
      rawType: "character"
    };
  }
  return {
    program: Object.freeze({
      kind: "datetimeFormat",
      input: input.program,
      inputFormat: program.inputFormat,
      outputFormat: program.outputFormat
    }),
    type: "string",
    rawType: "character"
  };
}

function rByExampleLiteralRawType(
  value: string | number | boolean | null
): "character" | "logical" | "integer" | "integer64" | "double" {
  if (value === null || typeof value === "boolean") return "logical";
  if (typeof value === "string") return "character";
  if (Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("Native R by-example rejects whole JSON numbers outside the safe integer range.");
    }
    if (value >= R_NON_MISSING_INTEGER_MINIMUM && value <= R_INTEGER_MAXIMUM) return "integer";
    return "integer64";
  }
  return "double";
}

function assertRByExamplePortableScalar(value: string | number | boolean | null): void {
  if (typeof value !== "number") return;
  if (Object.is(value, -0)) {
    throw new TypeError("Native R by-example rejects negative zero because JSON transport cannot preserve its sign.");
  }
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new TypeError("Native R by-example examples reject whole JSON numbers outside the safe integer range.");
  }
}

export function isRNumericRoundingStep(
  step: RPreviewTransformStep
): step is RoundNumberTransformStep | FloorNumberTransformStep | CeilNumberTransformStep {
  return step.kind === "roundNumber" || step.kind === "floorNumber" || step.kind === "ceilNumber";
}

export function rTransformStep(
  step: RPreviewTransformStep,
  inputSchema: readonly ColumnSchema[]
): RKernelTransformStep {
  if (step.kind === "customCode") {
    assertRKernelCustomCodeTransportCode(step.params.code);
    return deepFreeze(structuredClone(step));
  }
  if (step.kind === "sortRows") {
    const rules = resolveTransformSortRules(step.params.rules, inputSchema, "Sort rows");
    if (!rules[0]) throw new TypeError("Sort rows requires at least one R sort rule.");
    return deepFreeze({
      id: step.id,
      kind: "sortRows" as const,
      params: { rules: [...rules] as [RKernelSortRule, ...RKernelSortRule[]] }
    });
  }
  if (step.kind === "filterRows") {
    return deepFreeze({
      id: step.id,
      kind: "filterRows" as const,
      params: { filterModel: resolveTransformFilterModel(step.params.filterModel, inputSchema) }
    });
  }
  if (step.kind === "conditionalColumn") {
    if (!isTransformStep(step)) throw new TypeError("Conditional Column parameters are malformed.");
    const model = resolveTransformFilterModel(
      {
        filters: [{ column: step.params.column, type: step.params.columnType, predicates: [step.params.predicate] }],
        sort: []
      },
      inputSchema
    );
    const filter = model.filters[0];
    if (!filter) throw new TypeError("Conditional Column requires one R condition.");
    for (const arm of [step.params.trueValue, step.params.falseValue, step.params.missingValue]) {
      if (typeof arm === "string" && Buffer.byteLength(arm, "utf8") > R_FRAME_CONTRACT_LIMITS.textBytes) {
        throw new TypeError("Conditional Column text exceeds the native R text limit.");
      }
    }
    return deepFreeze({
      id: step.id,
      kind: "conditionalColumn" as const,
      params: {
        ...step.params,
        column: filter.column,
        columnType: filter.type,
        predicate: filter.predicates[0]!
      }
    });
  }
  if (step.kind === "expression") {
    if (!isTransformStep(step)) throw new TypeError("Expression parameters are malformed.");
    const bindNode = (node: ExpressionNode): ExpressionNode => {
      if (node.kind === "literal") {
        if (
          typeof node.value === "string" &&
          Buffer.byteLength(node.value, "utf8") > R_FRAME_CONTRACT_LIMITS.textBytes
        ) {
          throw new TypeError("Expression text exceeds the native R text limit.");
        }
        return { ...node };
      }
      if (node.kind === "column" || node.kind === "condition") {
        const column = requireTransformColumn(node.column, inputSchema, "Expression");
        if (column.type !== node.columnType) {
          throw new TypeError(
            `Expression declares ${node.columnType} for ${JSON.stringify(column.name)}, but the R column is ${column.type}.`
          );
        }
        if (node.kind === "condition") {
          for (const value of [node.predicate.value, node.predicate.secondValue]) {
            if (typeof value === "string" && Buffer.byteLength(value, "utf8") > R_FRAME_CONTRACT_LIMITS.textBytes) {
              throw new TypeError("Expression comparison text exceeds the native R text limit.");
            }
          }
        }
        return { ...node, column: { id: column.id, name: column.name } };
      }
      if (node.kind === "binary") {
        return { ...node, left: bindNode(node.left), right: bindNode(node.right) };
      }
      if (node.kind === "call") {
        return { ...node, arguments: node.arguments.map(bindNode) } as unknown as ExpressionNode;
      }
      if (node.kind === "logic") {
        return { ...node, operands: node.operands.map(bindNode) } as unknown as ExpressionNode;
      }
      return {
        ...node,
        branches: node.branches.map((branch) => ({
          when: bindNode(branch.when),
          then: bindNode(branch.then)
        })) as unknown as typeof node.branches,
        otherwise: bindNode(node.otherwise)
      };
    };
    const newColumn = step.params.newColumn;
    if (newColumn.length === 0 || Buffer.byteLength(newColumn, "utf8") > R_FRAME_CONTRACT_LIMITS.nameBytes) {
      throw new TypeError("Expression output name exceeds the native R name limit.");
    }
    if (newColumn.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
      throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
    }
    if (inputSchema.some((column) => column.name === newColumn)) {
      throw new TypeError(`The R column name ${JSON.stringify(newColumn)} already exists.`);
    }
    return deepFreeze({
      id: step.id,
      kind: "expression" as const,
      params: {
        newColumn,
        resultType: step.params.resultType,
        expression: bindNode(step.params.expression)
      }
    }) as RKernelTransformStep;
  }
  if (step.kind === "dropMissingRows") {
    const columns = resolveRowReductionColumns(step.params.columns, inputSchema, "Drop missing rows", true);
    return deepFreeze({
      id: step.id,
      kind: "dropMissingRows" as const,
      params: {
        ...(columns === undefined ? {} : { columns: [...columns] }),
        ...(step.params.how === undefined ? {} : { how: step.params.how })
      }
    });
  }
  if (step.kind === "dropDuplicates") {
    const columns = resolveRowReductionColumns(step.params.columns, inputSchema, "Drop duplicates", false);
    return deepFreeze({
      id: step.id,
      kind: "dropDuplicates" as const,
      params: {
        ...(columns === undefined
          ? {}
          : { columns: [...columns] as [RKernelColumnReference, ...RKernelColumnReference[]] }),
        ...(step.params.keep === undefined ? {} : { keep: step.params.keep })
      }
    });
  }
  if (step.kind === "byExample") return bindRByExampleStep(step, inputSchema);
  if (step.kind === "fillMissingValues") {
    if (!isTransformStep(step)) throw new TypeError("Fill Missing Values parameters are malformed.");
    const references = operationColumnReferences(step.params);
    if (references.length === 0) throw new TypeError("Fill Missing Values requires at least one target column.");
    const selected = references.map((reference) =>
      requireTransformColumn(reference, inputSchema, "Fill Missing Values")
    );
    const targetColumnIds = new Set(selected.map((column) => column.id));
    const replacement = freezeFillMissingReplacement(step.params.replacement, inputSchema, targetColumnIds);
    const params =
      step.params.columns !== undefined
        ? {
            columns: selected.map((column) => ({ id: column.id, name: column.name })),
            replacement
          }
        : {
            column: { id: selected[0]!.id, name: selected[0]!.name },
            replacement
          };
    return deepFreeze({ id: step.id, kind: "fillMissingValues" as const, params }) as RKernelTransformStep;
  }
  if (step.kind === "castColumn") {
    if (!isTransformStep(step)) throw new TypeError("Convert Type parameters are malformed.");
    const references = operationColumnReferences(step.params);
    if (references.length === 0) throw new TypeError("Convert Type requires at least one target column.");
    const selected = references.map((reference) => requireTransformColumn(reference, inputSchema, "Convert Type"));
    if (step.params.inputFormat !== undefined) {
      if (selected.some((source) => source.rawType !== "character")) {
        throw new TypeError(
          "Convert Type inputFormat requires an R character column. Convert the column to Text first."
        );
      }
    }
    return deepFreeze(structuredClone(step)) as RKernelTransformStep;
  }
  if (step.kind === "binColumn") {
    if (!isTransformStep(step)) throw new TypeError("Bin values parameters are malformed.");
    const source = requireTransformColumn(step.params.column, inputSchema, "Bin values");
    if (source.type !== "integer" && source.type !== "float" && source.type !== "decimal") {
      throw new TypeError("Bin values requires a numeric column.");
    }
    const newColumn = step.params.newColumn;
    if (newColumn.length === 0 || Buffer.byteLength(newColumn, "utf8") > R_FRAME_CONTRACT_LIMITS.nameBytes) {
      throw new TypeError("Bin values requires a bounded non-empty output name.");
    }
    if (newColumn.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
      throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
    }
    if (inputSchema.some((column) => column.name === newColumn)) {
      throw new TypeError(`The R column name ${JSON.stringify(newColumn)} already exists.`);
    }
    return deepFreeze(structuredClone(step)) as RKernelTransformStep;
  }
  if (step.kind === "pivotLonger") {
    [step.params.labelColumn, step.params.valueColumn].forEach((name, index) =>
      validatePivotLongerOutputName(name, index === 0 ? "Label column" : "Value column")
    );
    const keys = [step.params.labelColumn, step.params.valueColumn].map(portablePivotLongerNameKey);
    if (new Set(keys).size !== keys.length) {
      throw new TypeError("Pivot-longer output names must be distinct under the portable collision rule.");
    }
    return deepFreeze(structuredClone(step));
  }
  if (step.kind === "pivotWider") {
    validatePivotWiderOutputName(step.params.outputs[0].name, "Pivot wider output");
    for (const [index, output] of step.params.outputs.entries()) {
      validatePivotWiderOutputName(output.name, `Pivot wider output ${index + 1}`);
      pivotWiderKeyValue(output.key);
    }
    const outputNames = step.params.outputs.map((output) => portablePivotWiderNameKey(output.name));
    const outputKeys = step.params.outputs.map((output) => pivotWiderKeyValue(output.key));
    if (
      new Set(outputNames).size !== step.params.outputs.length ||
      new Set(outputKeys).size !== step.params.outputs.length
    ) {
      throw new TypeError("Pivot wider output names and keys must be unique.");
    }
    return deepFreeze(structuredClone(step));
  }
  if (step.kind === "replaceMatches") {
    if (step.params.spelling === "python") {
      throw new TypeError("This Replace step matches Python display text. Replay it with a Python library.");
    }
    const columns = step.params.columns.map((reference) => {
      const column = requireTransformColumn(reference, inputSchema, "Replace");
      return { id: column.id, name: column.name };
    });
    if (!columns[0]) throw new TypeError("Replace requires a non-empty R column selection.");
    return deepFreeze({
      id: step.id,
      kind: "replaceMatches" as const,
      params: {
        ...step.params,
        columns: [columns[0], ...columns.slice(1)] as [RKernelColumnReference, ...RKernelColumnReference[]],
        spelling: step.params.spelling
      }
    });
  }
  if (step.kind === "sliceRows") {
    if (!isTransformStep(step)) throw new TypeError("Slice rows parameters are malformed.");
    if (step.params.stratifyColumn !== undefined) {
      const column = requireTransformColumn(step.params.stratifyColumn, inputSchema, "Slice rows");
      if (
        column.type !== "string" &&
        column.type !== "integer" &&
        column.type !== "float" &&
        column.type !== "decimal" &&
        column.type !== "boolean" &&
        column.type !== "datetime" &&
        column.type !== "date" &&
        column.type !== "duration"
      ) {
        throw new TypeError("Slice rows can stratify only by an orderable scalar column.");
      }
    }
    return deepFreeze(structuredClone(step)) as RKernelTransformStep;
  }
  if (step.kind === "combineColumns") {
    if (!isTransformStep(step)) throw new TypeError("Combine columns parameters are malformed.");
    for (const reference of step.params.columns) {
      const column = requireTransformColumn(reference, inputSchema, "Combine columns");
      if (column.type !== "string") {
        throw new TypeError("Combine columns can join only text columns.");
      }
    }
    const delimiterBytes = Buffer.byteLength(step.params.delimiter, "utf8");
    if (delimiterBytes === 0 || delimiterBytes > R_FRAME_CONTRACT_LIMITS.textBytes) {
      throw new TypeError("Combine columns requires a bounded non-empty delimiter.");
    }
    const newColumn = step.params.newColumn;
    if (newColumn.length === 0 || Buffer.byteLength(newColumn, "utf8") > R_FRAME_CONTRACT_LIMITS.nameBytes) {
      throw new TypeError("Combine columns requires a bounded non-empty output name.");
    }
    if (newColumn.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
      throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
    }
    if (inputSchema.some((column) => column.name === newColumn)) {
      throw new TypeError(`The R column name ${JSON.stringify(newColumn)} already exists.`);
    }
    return deepFreeze(structuredClone(step)) as RKernelTransformStep;
  }
  if (step.kind === "appendFile") {
    if (!isTransformStep(step)) throw new TypeError("Append rows parameters are malformed.");
    return deepFreeze(structuredClone(step)) as RKernelTransformStep;
  }
  if (step.kind === "joinTables") {
    if (!isTransformStep(step)) throw new TypeError("Join tables parameters are malformed.");
    const keyIds = new Set<string>();
    const keys = step.params.keys.map((key) => {
      const column = requireTransformColumn(key.column, inputSchema, "Join tables");
      if (!LOOKUP_KEY_TYPES.has(column.type)) {
        throw new TypeError(
          `Join tables can match only text, integer, Boolean, or date keys; ${JSON.stringify(column.name)} is ${column.type}.`
        );
      }
      if (keyIds.has(column.id)) throw new TypeError("Join tables requires distinct key columns.");
      keyIds.add(column.id);
      return { column: { id: column.id, name: column.name }, rightColumn: key.rightColumn };
    });
    const existing = new Map(inputSchema.map((column) => [portablePivotLongerNameKey(column.name), column.name]));
    const added = new Set<string>();
    const columns = step.params.columns.map((output, index) => {
      validatePivotLongerOutputName(output.newColumn, `Join tables output ${index + 1}`);
      const key = portablePivotLongerNameKey(output.newColumn);
      if (key.startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
        throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
      }
      const taken = existing.get(key);
      if (taken !== undefined) {
        throw new TypeError(
          `Join tables would add ${JSON.stringify(output.newColumn)}, but the data already has a column named ${JSON.stringify(taken)}.`
        );
      }
      if (added.has(key)) throw new TypeError("Join tables output names must be unique, ignoring case.");
      added.add(key);
      return { rightColumn: output.rightColumn, newColumn: output.newColumn };
    });
    return deepFreeze({
      id: step.id,
      kind: "joinTables" as const,
      params: {
        joinType: step.params.joinType,
        ...(step.params.file === undefined ? {} : { file: step.params.file }),
        ...(step.params.variable === undefined ? {} : { variable: step.params.variable }),
        keys,
        columns
      }
    }) as RKernelTransformStep;
  }
  if (step.kind === "markDuplicates") {
    const columns = resolveRowReductionColumns(step.params.columns, inputSchema, "Mark duplicates", false);
    if (!columns?.[0]) throw new TypeError("Mark duplicates requires a non-empty R column selection.");
    return deepFreeze({
      id: step.id,
      kind: "markDuplicates" as const,
      params: {
        columns: [columns[0], ...columns.slice(1)] as [RKernelColumnReference, ...RKernelColumnReference[]],
        newColumn: step.params.newColumn
      }
    });
  }
  if (step.kind === "windowFunction") {
    if (!isTransformStep(step)) throw new TypeError("Window function parameters are malformed.");
    const orderedTypes = new Set(["string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"]);
    const numericTypes = new Set(["integer", "float", "decimal"]);
    const bindingColumn = (reference: RKernelColumnReference, label: string) => {
      const column = requireTransformColumn(reference, inputSchema, "Window function");
      if (!orderedTypes.has(column.type)) {
        throw new TypeError(`Window function ${label} must be an orderable scalar column.`);
      }
      return Object.freeze({ id: column.id, name: column.name });
    };
    const partitionBy = step.params.partitionBy.map((reference, index) =>
      bindingColumn(reference, `partition ${index + 1}`)
    );
    const orderBy = step.params.orderBy.map((rule, index) => ({
      column: bindingColumn(rule.column, `order ${index + 1}`),
      direction: rule.direction,
      nulls: rule.nulls
    }));
    const ranking = ["row_number", "rank", "dense_rank"].includes(step.params.function);
    const numeric = [
      "cumsum",
      "cummean",
      "cummin",
      "cummax",
      "rolling_mean",
      "rolling_sum",
      "pct_change",
      "percent_of_group"
    ].includes(step.params.function);
    let column: { id: string; name: string } | undefined;
    if (!ranking) {
      if (!step.params.column) throw new TypeError("Window function requires a value column.");
      const bound = bindingColumn(step.params.column, "value column");
      if (numeric) {
        const source = requireTransformColumn(step.params.column, inputSchema, "Window function");
        if (!numericTypes.has(source.type)) {
          throw new TypeError("This window function requires a numeric column.");
        }
      }
      column = bound;
    }
    const newColumn = step.params.newColumn;
    if (newColumn.length === 0 || Buffer.byteLength(newColumn, "utf8") > R_FRAME_CONTRACT_LIMITS.nameBytes) {
      throw new TypeError("Window function requires a bounded non-empty output name.");
    }
    if (newColumn.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
      throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
    }
    if (inputSchema.some((source) => source.name === newColumn)) {
      throw new TypeError(`The R column name ${JSON.stringify(newColumn)} already exists.`);
    }
    return deepFreeze({
      id: step.id,
      kind: "windowFunction" as const,
      params: {
        function: step.params.function,
        partitionBy,
        orderBy,
        ...(column === undefined ? {} : { column }),
        ...(step.params.offset === undefined ? {} : { offset: step.params.offset }),
        ...(step.params.window === undefined ? {} : { window: step.params.window }),
        newColumn
      }
    }) as RKernelTransformStep;
  }
  if (step.kind === "groupBy" && (!step.params.keys[0] || !step.params.aggregations[0])) {
    throw new TypeError("Group and aggregate requires a key and an aggregation.");
  }
  if (step.kind === "selectColumns" && !step.params.columns[0]) {
    throw new TypeError("Select Columns requires at least one R column.");
  }
  if (step.kind === "dropColumns" && !step.params.columns[0]) {
    throw new TypeError("Drop Columns requires at least one R column.");
  }
  if (step.kind === "oneHotEncode" && !step.params.columns[0]) {
    throw new TypeError("One-hot encoding requires at least one R column.");
  }
  return deepFreeze(structuredClone(step)) as RKernelTransformStep;
}

function resolveRowReductionColumns(
  columns: readonly RKernelColumnReference[] | undefined,
  inputSchema: readonly ColumnSchema[],
  operation: "Drop missing rows" | "Drop duplicates" | "Mark duplicates",
  allowEmpty: boolean
): readonly RKernelColumnReference[] | undefined {
  if (operation !== "Drop missing rows") {
    const selectedIds = columns === undefined ? undefined : new Set(columns.map((column) => column.id));
    if (
      inputSchema.some(
        (column) =>
          (selectedIds === undefined || selectedIds.has(column.id)) &&
          (column.type === "list" || column.type === "struct")
      )
    )
      throw new TypeError(
        `${operation} requires scalar comparison columns; extract or explode selected nested columns first.`
      );
  }
  if (columns === undefined) return undefined;
  if (allowEmpty && columns.length === 0) return undefined;
  if ((!allowEmpty && columns.length === 0) || columns.length > inputSchema.length) {
    throw new TypeError(`${operation} requires a bounded${allowEmpty ? "" : " non-empty"} R column selection.`);
  }
  const seen = new Set<string>();
  return Object.freeze(
    columns.map((reference) => {
      if (seen.has(reference.id)) throw new TypeError(`${operation} cannot target the same R column more than once.`);
      seen.add(reference.id);
      const matches = inputSchema.filter((column) => column.id === reference.id && column.name === reference.name);
      if (matches.length !== 1) {
        throw new TypeError(`${operation} contains a column reference that no longer matches the active R dataframe.`);
      }
      const column = matches[0] as ColumnSchema;
      if (column.name.toLowerCase().startsWith(R_PRIVATE_ROW_ID_PREFIX)) {
        throw new TypeError("Open Wrangler's reserved private row-identity column may not be transformed.");
      }
      return Object.freeze({ id: column.id, name: column.name });
    })
  );
}
