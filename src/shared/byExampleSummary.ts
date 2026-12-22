import type { ByExampleProgram, ByExampleTransformStep, JsonScalar } from "./protocol";

const ARITHMETIC_SYMBOLS = {
  add: "+",
  subtract: "-",
  multiply: "*",
  divide: "/"
} as const;

function quote(text: string): string {
  return JSON.stringify(text);
}

function literalSummary(value: JsonScalar): string {
  return JSON.stringify(value);
}

function joinList(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}

function operandSummary(program: ByExampleProgram): string {
  const summary = byExampleProgramSummary(program);
  return program.kind === "arithmetic" ? `(${summary})` : summary;
}

export function byExampleProgramSummary(program: ByExampleProgram): string {
  switch (program.kind) {
    case "column":
      return `\`${program.column.name}\``;
    case "literal":
      return literalSummary(program.value);
    case "slice": {
      const input = operandSummary(program.input);
      if (program.stop === undefined || program.stop === null) {
        return program.start === 0
          ? `all characters of ${input}`
          : `characters from position ${program.start + 1} to the end of ${input}`;
      }
      if (program.stop <= program.start) return `no characters from ${input}`;
      return `characters ${program.start + 1} to ${program.stop} of ${input}`;
    }
    case "split":
      return `split ${operandSummary(program.input)} on ${quote(program.delimiter)} and take part ${program.index + 1}`;
    case "concat":
      return `combine ${joinList(program.parts.map(operandSummary))}`;
    case "regexExtract":
      return `extract group ${program.group} from ${operandSummary(program.input)} with regex ${quote(program.pattern)}`;
    case "regexReplace":
      return `replace regex ${quote(program.pattern)} with ${quote(program.replacement)} in ${operandSummary(program.input)}`;
    case "case":
      switch (program.style) {
        case "lower":
          return `lowercase ${operandSummary(program.input)}`;
        case "upper":
          return `uppercase ${operandSummary(program.input)}`;
        case "capitalize":
          return `capitalize ${operandSummary(program.input)}`;
        default:
          return unsupportedCaseStyle(program.style);
      }
    case "datetimeFormat":
      return `reformat ${operandSummary(program.input)} from ${quote(program.inputFormat)} to ${quote(program.outputFormat)}`;
    case "arithmetic":
      return `${operandSummary(program.left)} ${ARITHMETIC_SYMBOLS[program.operator]} ${operandSummary(program.right)}`;
    default:
      return unknownProgram(program);
  }
}

export function byExampleStepSummary(step: ByExampleTransformStep): string | undefined {
  return step.params.program ? byExampleProgramSummary(step.params.program) : undefined;
}

function unsupportedCaseStyle(style: never): never {
  throw new Error(`Unsupported by-example case style: ${String(style)}`);
}

function unknownProgram(program: never): never {
  throw new Error(`Unsupported by-example program: ${JSON.stringify(program)}`);
}
