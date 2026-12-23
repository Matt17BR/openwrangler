import { formulaOperators, predicateOperators } from "./operationCatalog.generated";
import type {
  ColumnReference,
  FormulaParams,
  PredicateFilter,
  TransformFilterModel,
  TransformStep
} from "./protocol.generated";

type PredicateOperator = PredicateFilter["operator"];

export const EXPRESSION_IR_VERSION = 1 as const;

export type FormulaOperator = (typeof formulaOperators)[number];
export type FormulaOperandIr =
  | { readonly kind: "column"; readonly reference: ColumnReference }
  | { readonly kind: "literal"; readonly value: unknown };
export type FormulaBinaryStepIr = {
  readonly kind: "binary";
  readonly operator: FormulaOperator;
  readonly right: FormulaOperandIr;
};
export interface FormulaExpressionIr {
  readonly kind: "formula";
  readonly version: typeof EXPRESSION_IR_VERSION;
  readonly left: { readonly kind: "column"; readonly reference: ColumnReference };
  readonly steps: readonly FormulaBinaryStepIr[];
}

export interface PredicateClauseIr {
  readonly kind: "predicate";
  readonly operator: PredicateOperator;
  readonly value?: unknown;
  readonly secondValue?: unknown;
}

export interface FilterClauseIr {
  readonly kind: "filter";
  readonly version: typeof EXPRESSION_IR_VERSION;
  readonly logic: "and" | "or";
  readonly filters: readonly {
    readonly kind: "columnFilter";
    readonly column: string;
    readonly type: string;
    readonly logic: "and" | "or";
    readonly predicates: readonly PredicateClauseIr[];
  }[];
  readonly sort: readonly unknown[];
}

export type TextOperationKind =
  "findReplace" | "stripText" | "splitText" | "lowerText" | "upperText" | "capitalizeText";

export type DatetimeOperationKind =
  "extractDatetimePart" | "truncateDatetime" | "dateDiff" | "dateAdd" | "convertTimezone";

export type WindowFunctionKind =
  | "row_number"
  | "rank"
  | "dense_rank"
  | "lag"
  | "lead"
  | "cumsum"
  | "cummean"
  | "cummin"
  | "cummax"
  | "rolling_mean"
  | "rolling_sum"
  | "pct_change"
  | "percent_of_group";

export interface TextClauseIr {
  readonly kind: "text";
  readonly version: typeof EXPRESSION_IR_VERSION;
  readonly operation: TextOperationKind;
  readonly input: { readonly kind: "column"; readonly reference: ColumnReference };
  readonly output?: string;
  readonly find?: string;
  readonly replacement?: string;
  readonly regex?: boolean;
  readonly characters?: string | null;
  readonly delimiter?: string;
  readonly index?: number;
}

export interface DatetimeClauseIr {
  readonly kind: "datetime";
  readonly version: typeof EXPRESSION_IR_VERSION;
  readonly operation: DatetimeOperationKind;
  readonly input: { readonly kind: "column"; readonly reference: ColumnReference };
  readonly endInput?: { readonly kind: "column"; readonly reference: ColumnReference };
  readonly output?: string;
  readonly [option: string]: unknown;
}

export interface WindowClauseIr {
  readonly kind: "window";
  readonly version: typeof EXPRESSION_IR_VERSION;
  readonly function: WindowFunctionKind;
  readonly partitionBy: readonly { readonly kind: "column"; readonly reference: ColumnReference }[];
  readonly orderBy: readonly unknown[];
  readonly output?: string;
  readonly [option: string]: unknown;
}

const formulaOperatorSet = new Set<string>(formulaOperators);
const predicateOperatorSet = new Set<string>(predicateOperators);
const nullPredicateOperators = new Set<string>(["isNull", "isNotNull", "isNaN", "isNotNaN"]);
const textOperations = new Set<string>([
  "findReplace",
  "stripText",
  "splitText",
  "lowerText",
  "upperText",
  "capitalizeText"
]);
const datetimeOperations = new Set<string>([
  "extractDatetimePart",
  "truncateDatetime",
  "dateDiff",
  "dateAdd",
  "convertTimezone"
]);
const windowFunctions = new Set<string>([
  "row_number",
  "rank",
  "dense_rank",
  "lag",
  "lead",
  "cumsum",
  "cummean",
  "cummin",
  "cummax",
  "rolling_mean",
  "rolling_sum",
  "pct_change",
  "percent_of_group"
]);

export function columnExpression(reference: ColumnReference): {
  readonly kind: "column";
  readonly reference: ColumnReference;
} {
  if (typeof reference.id !== "string" || reference.id.length === 0 || typeof reference.name !== "string") {
    throw new TypeError("Expression column references require a non-empty id and a string name.");
  }
  return Object.freeze({ kind: "column", reference: Object.freeze({ id: reference.id, name: reference.name }) });
}

function formulaRightExpression(
  operator: unknown,
  rightColumn: ColumnReference | undefined,
  value: unknown,
  hasValue: boolean
): FormulaOperandIr {
  if (typeof operator !== "string" || !formulaOperatorSet.has(operator)) {
    throw new TypeError("Formula operator is not supported.");
  }
  const hasColumn = rightColumn !== undefined;
  if (hasColumn === hasValue) throw new TypeError("Formula requires exactly one right column or value.");
  return hasColumn
    ? Object.freeze({
        kind: "column" as const,
        reference: Object.freeze({ id: rightColumn.id, name: rightColumn.name })
      })
    : Object.freeze({ kind: "literal" as const, value });
}

export function formulaExpression(params: FormulaParams): FormulaExpressionIr {
  const left = columnExpression(params.leftColumn);
  const steps: FormulaBinaryStepIr[] = [];
  if ("terms" in params && params.terms !== undefined) {
    if (params.terms.length < 1 || params.terms.length > 8) {
      throw new TypeError("Formula terms must contain between 1 and 8 entries.");
    }
    for (const term of params.terms) {
      const right =
        "rightColumn" in term
          ? formulaRightExpression(term.operator, term.rightColumn, undefined, false)
          : formulaRightExpression(term.operator, undefined, term.value, true);
      steps.push(
        Object.freeze({
          kind: "binary" as const,
          operator: term.operator as FormulaOperator,
          right
        })
      );
    }
  } else {
    if (typeof params.operator !== "string" || !formulaOperatorSet.has(params.operator)) {
      throw new TypeError("Formula operator is not supported.");
    }
    const right =
      "rightColumn" in params
        ? formulaRightExpression(params.operator, params.rightColumn, undefined, false)
        : formulaRightExpression(params.operator, undefined, params.value, true);
    steps.push(
      Object.freeze({
        kind: "binary" as const,
        operator: params.operator as FormulaOperator,
        right
      })
    );
  }
  return Object.freeze({
    kind: "formula" as const,
    version: EXPRESSION_IR_VERSION,
    left,
    steps: Object.freeze(steps)
  });
}

export function predicateClause(predicate: PredicateFilter): PredicateClauseIr {
  if (typeof predicate.operator !== "string" || !predicateOperatorSet.has(predicate.operator)) {
    throw new TypeError("Predicate operator is not supported.");
  }
  if (nullPredicateOperators.has(predicate.operator)) {
    return Object.freeze({ kind: "predicate" as const, operator: predicate.operator });
  }
  if (!Object.prototype.hasOwnProperty.call(predicate, "value")) {
    throw new TypeError(`Predicate operator ${predicate.operator} requires a value.`);
  }
  const clause: Record<string, unknown> = {
    kind: "predicate",
    operator: predicate.operator,
    value: predicate.value
  };
  if (predicate.operator === "between") {
    if (!Object.prototype.hasOwnProperty.call(predicate, "secondValue")) {
      throw new TypeError("Between predicates require secondValue.");
    }
    clause.secondValue = predicate.secondValue;
  }
  return Object.freeze(clause) as unknown as PredicateClauseIr;
}

export function filterClause(model: TransformFilterModel): FilterClauseIr {
  const filters = model.filters.map((columnFilter) => {
    const column = typeof columnFilter.column === "string" ? columnFilter.column : columnFilter.column.name;
    return Object.freeze({
      kind: "columnFilter" as const,
      column,
      type: columnFilter.type,
      logic: columnFilter.logic ?? "and",
      predicates: Object.freeze(columnFilter.predicates.map(predicateClause))
    });
  });
  return Object.freeze({
    kind: "filter" as const,
    version: EXPRESSION_IR_VERSION,
    logic: model.logic ?? "and",
    filters: Object.freeze(filters),
    sort: Object.freeze([...model.sort])
  });
}

export function textClause(kind: TextOperationKind, params: Record<string, unknown>): TextClauseIr {
  if (!textOperations.has(kind)) throw new TypeError(`Unsupported text operation: ${kind}`);
  const column = params.column;
  if (!column || typeof column !== "object") throw new TypeError(`${kind} requires a column reference.`);
  const clause: Record<string, unknown> = {
    kind: "text",
    version: EXPRESSION_IR_VERSION,
    operation: kind,
    input: columnExpression(column as ColumnReference)
  };
  if (typeof params.newColumn === "string" && params.newColumn.length > 0) clause.output = params.newColumn;
  if (kind === "findReplace") {
    clause.find = params.find;
    clause.replacement = params.replacement;
    clause.regex = params.regex === true;
  } else if (kind === "stripText") {
    clause.characters = params.characters;
  } else if (kind === "splitText") {
    clause.delimiter = params.delimiter;
    clause.index = params.index;
  }
  return Object.freeze(clause) as unknown as TextClauseIr;
}

export function datetimeClause(operation: DatetimeOperationKind, params: Record<string, unknown>): DatetimeClauseIr {
  if (!datetimeOperations.has(operation)) throw new TypeError(`Unsupported datetime operation: ${operation}`);
  if (operation === "dateDiff") {
    const startColumn = params.startColumn;
    const endColumn = params.endColumn;
    if (!startColumn || typeof startColumn !== "object" || !endColumn || typeof endColumn !== "object") {
      throw new TypeError(`${operation} requires start and end column references.`);
    }
    const clause: Record<string, unknown> = {
      kind: "datetime",
      version: EXPRESSION_IR_VERSION,
      operation,
      input: columnExpression(startColumn as ColumnReference),
      endInput: columnExpression(endColumn as ColumnReference)
    };
    if (typeof params.newColumn === "string" && params.newColumn.length > 0) clause.output = params.newColumn;
    for (const [key, value] of Object.entries(params)) {
      if (key !== "startColumn" && key !== "endColumn" && key !== "newColumn") clause[key] = value;
    }
    return Object.freeze(clause) as unknown as DatetimeClauseIr;
  }
  const column = params.column;
  if (!column || typeof column !== "object") throw new TypeError(`${operation} requires a column reference.`);
  const clause: Record<string, unknown> = {
    kind: "datetime",
    version: EXPRESSION_IR_VERSION,
    operation,
    input: columnExpression(column as ColumnReference)
  };
  if (typeof params.newColumn === "string" && params.newColumn.length > 0) clause.output = params.newColumn;
  for (const [key, value] of Object.entries(params)) {
    if (key !== "column" && key !== "newColumn") clause[key] = value;
  }
  return Object.freeze(clause) as unknown as DatetimeClauseIr;
}

export function windowClause(params: Record<string, unknown>): WindowClauseIr {
  const functionName = params.function;
  if (typeof functionName !== "string" || !windowFunctions.has(functionName)) {
    throw new TypeError("Window function is not supported.");
  }
  const partitionBy = Array.isArray(params.partitionBy) ? params.partitionBy : [];
  const orderBy = Array.isArray(params.orderBy) ? params.orderBy : [];
  const clause: Record<string, unknown> = {
    kind: "window",
    version: EXPRESSION_IR_VERSION,
    function: functionName,
    partitionBy: Object.freeze(partitionBy.map((reference) => columnExpression(reference as ColumnReference))),
    orderBy: Object.freeze([...orderBy])
  };
  if (typeof params.newColumn === "string" && params.newColumn.length > 0) clause.output = params.newColumn;
  for (const [key, value] of Object.entries(params)) {
    if (key !== "function" && key !== "partitionBy" && key !== "orderBy" && key !== "newColumn") clause[key] = value;
  }
  return Object.freeze(clause) as unknown as WindowClauseIr;
}

export function stepClause(step: TransformStep): unknown {
  switch (step.kind) {
    case "formula":
      return formulaExpression(step.params);
    case "filterRows":
      return filterClause(step.params.filterModel);
    case "findReplace":
    case "stripText":
    case "splitText":
    case "lowerText":
    case "upperText":
    case "capitalizeText":
      return textClause(step.kind, step.params as unknown as Record<string, unknown>);
    case "windowFunction":
      return windowClause(step.params as unknown as Record<string, unknown>);
    default:
      return undefined;
  }
}
