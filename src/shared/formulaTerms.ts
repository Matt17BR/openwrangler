import { MAX_FORMULA_TERMS } from "./formulaLiteral";
import type { ColumnReference, FormulaOperator, FormulaParams, FormulaTerm } from "./protocol.generated";

export const formulaOperators = ["add", "subtract", "multiply", "divide", "modulo", "power"] as const;

export const formulaOperatorSymbols: Record<FormulaOperator, string> = {
  add: "+",
  subtract: "-",
  multiply: "*",
  divide: "/",
  modulo: "%",
  power: "^"
};

export function isFormulaOperator(value: unknown): value is FormulaOperator {
  return typeof value === "string" && formulaOperators.includes(value as FormulaOperator);
}

export function formulaParamsTerms(params: FormulaParams): FormulaTerm[] {
  if ("terms" in params && params.terms !== undefined) return [...params.terms];
  if (params.operator === undefined) return [];
  if (params.rightColumn !== undefined) return [{ operator: params.operator, rightColumn: params.rightColumn }];
  if (params.value !== undefined) return [{ operator: params.operator, value: params.value }];
  return [];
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
