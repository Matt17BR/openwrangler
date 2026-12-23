import { MAX_FORMULA_TERMS } from "./formulaLiteral";
import { formulaExpression } from "./expressionIr";
import type { ColumnReference, FormulaParams, FormulaTerm } from "./protocol.generated";
import { formulaOperators } from "./operationCatalog.generated";

export { formulaOperators };

export const formulaOperatorSymbols = {
  add: "+",
  subtract: "-",
  multiply: "*",
  divide: "/",
  modulo: "%",
  power: "^"
} as const satisfies Record<(typeof formulaOperators)[number], string>;

export function isFormulaOperator(value: unknown): value is (typeof formulaOperators)[number] {
  return typeof value === "string" && (formulaOperators as readonly string[]).includes(value);
}

export function formulaParamsTerms(params: FormulaParams): FormulaTerm[] {
  if ("terms" in params && params.terms !== undefined) return [...params.terms];
  if (params.operator === undefined) return [];
  const expression = formulaExpression(params);
  const terms: FormulaTerm[] = [];
  for (const step of expression.steps) {
    if (step.right.kind === "column") {
      terms.push({ operator: step.operator, rightColumn: step.right.reference } as FormulaTerm);
    } else {
      terms.push({ operator: step.operator, value: step.right.value } as FormulaTerm);
    }
  }
  return terms;
}

export function formulaOperandReferences(params: FormulaParams): { label: string; reference: ColumnReference }[] {
  const references = [{ label: "left formula column", reference: params.leftColumn }];
  if ("terms" in params && params.terms !== undefined) {
    params.terms.forEach((term, index) => {
      if ("rightColumn" in term) {
        references.push({ label: `formula term ${index + 1} right column`, reference: term.rightColumn });
      }
    });
  } else if (params.rightColumn !== undefined) {
    references.push({ label: "right formula column", reference: params.rightColumn });
  }
  return references;
}

export { MAX_FORMULA_TERMS };
