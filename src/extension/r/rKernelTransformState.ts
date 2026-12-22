import { operationKinds } from "../../shared/operationCatalog.generated";
import type {
  ByExampleProgram,
  ColumnSchema,
  FilterRowsTransformStep,
  RetainedTransformStep
} from "../../shared/protocol";
import { isRetainedTransformStep } from "../../shared/protocolValidation";
import type { RRetainedByExampleStep, RTransformStep, RTransformStepWithoutByExample } from "./rKernelTransformBinding";

const supportedRStepKinds = new Set<string>(operationKinds);

function assertValidByExampleProgram(program: ByExampleProgram): void {
  if (program.kind === "concat") {
    if (program.parts.length === 0) {
      throw new TypeError("A retained by-example concat program requires at least one part.");
    }
    for (const part of program.parts) assertValidByExampleProgram(part);
    return;
  }
  if (program.kind === "arithmetic") {
    assertValidByExampleProgram(program.left);
    assertValidByExampleProgram(program.right);
    return;
  }
  if (program.kind !== "column" && program.kind !== "literal") {
    assertValidByExampleProgram(program.input);
  }
}

export function copyByExampleProgram(program: ByExampleProgram): ByExampleProgram {
  assertValidByExampleProgram(program);
  return structuredClone(program);
}

export function copyTransformFilterModel(
  model: FilterRowsTransformStep["params"]["filterModel"]
): FilterRowsTransformStep["params"]["filterModel"] {
  return structuredClone(model);
}

export function copyRTransformStep(step: RTransformStep): RTransformStep {
  if (step.kind === "byExample") {
    if (!step.params.sourceColumns[0] || !step.params.examples[0] || !step.params.examples[1]) {
      throw new TypeError("A retained by-example step is missing its bounded sources or examples.");
    }
    assertValidByExampleProgram(step.params.program);
  } else if (step.kind === "sortRows" && !step.params.rules[0]) {
    throw new TypeError("Sort rows requires at least one R sort rule.");
  } else if (step.kind === "dropDuplicates" && step.params.columns !== undefined && !step.params.columns[0]) {
    throw new TypeError("Drop duplicates requires at least one column when a subset is selected.");
  }
  return structuredClone(step);
}

export function copyRetainedStep(step: RetainedTransformStep): RTransformStep {
  if (!supportedRStepKinds.has(step.kind)) {
    throw new TypeError("The R bridge retained an unsupported cleaning step.");
  }
  if (step.kind === "byExample") {
    if (
      !isRetainedTransformStep(step) ||
      step.params.warnings === undefined ||
      step.params.candidateCount === undefined
    ) {
      throw new TypeError("The R bridge retained an incomplete by-example step.");
    }
    return copyRTransformStep(step as RRetainedByExampleStep);
  }
  return copyRTransformStep(step as RTransformStepWithoutByExample);
}

export function retainedKeyPrefix(
  sourceKeyColumnIds: readonly string[],
  schema: readonly ColumnSchema[]
): readonly string[] {
  const ids = new Set(schema.map((column) => column.id));
  const retained: string[] = [];
  for (const id of sourceKeyColumnIds) {
    if (!ids.has(id)) break;
    retained.push(id);
  }
  return retained;
}
