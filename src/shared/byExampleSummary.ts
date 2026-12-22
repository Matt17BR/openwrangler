import type { ByExampleProgram, ByExampleTransformStep, JsonScalar } from "./protocol";

const ARITHMETIC_SYMBOLS = {
  add: "+",
  subtract: "-",
  multiply: "*",
  divide: "/"
} as const;

export type ByExampleSummaryToken = { kind: "text"; text: string } | { kind: "column"; name: string };

function textToken(text: string): ByExampleSummaryToken {
  return { kind: "text", text };
}

function quote(text: string): string {
  return JSON.stringify(text);
}

function literalSummary(value: JsonScalar): string {
  return JSON.stringify(value);
}

function joinTokenParts(parts: readonly ByExampleSummaryToken[][]): ByExampleSummaryToken[] {
  if (parts.length <= 1) return [...(parts[0] ?? [])];
  if (parts.length === 2) return [...parts[0]!, textToken(" and "), ...parts[1]!];
  const tokens: ByExampleSummaryToken[] = [];
  for (const [index, part] of parts.entries()) {
    if (index > 0) tokens.push(textToken(index === parts.length - 1 ? ", and " : ", "));
    tokens.push(...part);
  }
  return tokens;
}

function operandTokens(program: ByExampleProgram): ByExampleSummaryToken[] {
  const summary = programSummaryTokens(program);
  return program.kind === "arithmetic" ? [textToken("("), ...summary, textToken(")")] : summary;
}

function programSummaryTokens(program: ByExampleProgram): ByExampleSummaryToken[] {
  switch (program.kind) {
    case "column":
      return [{ kind: "column", name: program.column.name }];
    case "literal":
      return [textToken(literalSummary(program.value))];
    case "slice": {
      const input = operandTokens(program.input);
      if (program.stop === undefined || program.stop === null) {
        return program.start === 0
          ? [textToken("all characters of "), ...input]
          : [textToken(`characters from position ${program.start + 1} to the end of `), ...input];
      }
      if (program.stop <= program.start) return [textToken("no characters from "), ...input];
      return [textToken(`characters ${program.start + 1} to ${program.stop} of `), ...input];
    }
    case "split":
      return [
        textToken("split "),
        ...operandTokens(program.input),
        textToken(` on ${quote(program.delimiter)} and take part ${program.index + 1}`)
      ];
    case "concat":
      return [textToken("combine "), ...joinTokenParts(program.parts.map(operandTokens))];
    case "regexExtract":
      return [
        textToken(`extract group ${program.group} from `),
        ...operandTokens(program.input),
        textToken(` with regex ${quote(program.pattern)}`)
      ];
    case "regexReplace":
      return [
        textToken(`replace regex ${quote(program.pattern)} with ${quote(program.replacement)} in `),
        ...operandTokens(program.input)
      ];
    case "case":
      switch (program.style) {
        case "lower":
          return [textToken("lowercase "), ...operandTokens(program.input)];
        case "upper":
          return [textToken("uppercase "), ...operandTokens(program.input)];
        case "capitalize":
          return [textToken("capitalize "), ...operandTokens(program.input)];
        default:
          return unsupportedCaseStyle(program.style);
      }
    case "datetimeFormat":
      return [
        textToken("reformat "),
        ...operandTokens(program.input),
        textToken(` from ${quote(program.inputFormat)} to ${quote(program.outputFormat)}`)
      ];
    case "arithmetic":
      return [
        ...operandTokens(program.left),
        textToken(` ${ARITHMETIC_SYMBOLS[program.operator]} `),
        ...operandTokens(program.right)
      ];
    default:
      return unknownProgram(program);
  }
}

function tokensToText(tokens: readonly ByExampleSummaryToken[]): string {
  return tokens.map((token) => (token.kind === "column" ? token.name : token.text)).join("");
}

export function byExampleProgramSummaryTokens(program: ByExampleProgram): ByExampleSummaryToken[] {
  return programSummaryTokens(program);
}

export function byExampleProgramSummary(program: ByExampleProgram): string {
  return tokensToText(programSummaryTokens(program));
}

export function byExampleStepSummaryTokens(step: ByExampleTransformStep): ByExampleSummaryToken[] | undefined {
  return step.params.program ? byExampleProgramSummaryTokens(step.params.program) : undefined;
}

export function byExampleStepSummary(step: ByExampleTransformStep): string | undefined {
  const tokens = byExampleStepSummaryTokens(step);
  return tokens ? tokensToText(tokens) : undefined;
}

function unsupportedCaseStyle(style: never): never {
  throw new Error(`Unsupported by-example case style: ${String(style)}`);
}

function unknownProgram(program: never): never {
  throw new Error(`Unsupported by-example program: ${JSON.stringify(program)}`);
}
