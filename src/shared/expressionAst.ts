import type {
  ColumnReference,
  ColumnType,
  ExpressionNode,
  ExpressionParams,
  PredicateFilter
} from "./protocol.generated";
import { formulaOperators, predicateOperators } from "./operationCatalog.generated";
import { hasAtMostViewValueTextCodePoints, MAX_VIEW_VALUE_TEXT_CHARACTERS } from "./viewValueLimits";
import { hasUnpairedSurrogate, isRecord } from "./runtimeGuards";

export const MAX_EXPRESSION_NODES = 64;
export const MAX_EXPRESSION_DEPTH = 16;
export const MAX_EXPRESSION_CASE_BRANCHES = 16;
export const MAX_EXPRESSION_CALL_ARGUMENTS = 8;
export const MAX_EXPRESSION_ROUND_DIGITS = 12;

export const expressionCallFunctions = Object.freeze([
  "abs",
  "round",
  "clip",
  "log",
  "sqrt",
  "coalesce",
  "lower",
  "upper",
  "trim",
  "length",
  "concat"
] as const);
export type ExpressionCallFunction = (typeof expressionCallFunctions)[number];

export type ExpressionValueType = "number" | "string" | "boolean" | "null";

const COLUMN_TYPES = new Set<ColumnType>([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration",
  "binary",
  "list",
  "struct",
  "unknown"
]);
const FORMULA_OPERATOR_SET = new Set<string>(formulaOperators);
const PREDICATE_OPERATOR_SET = new Set<string>(predicateOperators);
const CALL_FUNCTION_SET = new Set<string>(expressionCallFunctions);
const NULL_PREDICATE_OPERATORS = new Set(["isNull", "isNotNull", "isNaN", "isNotNaN"]);
const PREDICATE_OPERATORS_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
  string: [
    "contains",
    "startsWith",
    "endsWith",
    "equals",
    "notEquals",
    "gt",
    "gte",
    "lt",
    "lte",
    "between",
    "isNull",
    "isNotNull"
  ],
  integer: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"],
  float: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull", "isNaN", "isNotNaN"],
  decimal: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"],
  boolean: ["equals", "notEquals", "isNull", "isNotNull"],
  datetime: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"],
  date: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"],
  duration: ["equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"],
  binary: ["isNull", "isNotNull"],
  list: ["isNull", "isNotNull"],
  struct: ["isNull", "isNotNull"],
  unknown: ["isNull", "isNotNull"]
};
const VALUE_COLUMN_TYPES: Readonly<Record<string, ExpressionValueType>> = {
  integer: "number",
  float: "number",
  decimal: "number",
  string: "string",
  boolean: "boolean"
};

export class ExpressionAstError extends Error {}

export function expressionPredicateOperators(type: ColumnType): readonly PredicateFilter["operator"][] {
  return (PREDICATE_OPERATORS_BY_TYPE[type] ?? ["isNull", "isNotNull"]) as readonly PredicateFilter["operator"][];
}

function fail(message: string): never {
  throw new ExpressionAstError(message);
}

function exactRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = []
): Record<string, unknown> {
  if (!isRecord(value)) fail("Expression node must be an object.");
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`Expression node contains unknown field: ${key}.`);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail(`Expression node is missing required field: ${key}.`);
  }
  return value;
}

export function isExpressionColumnReference(value: unknown): value is ColumnReference {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    !hasUnpairedSurrogate(value.name)
  );
}

function validateColumnReference(value: unknown, label: string): ColumnReference {
  if (!isExpressionColumnReference(value)) fail(`${label} must be a column reference with id and name.`);
  return value;
}

function validatePredicate(value: unknown, columnType: ColumnType, label: string): PredicateFilter {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  const allowed = new Set(["kind", "operator", "value", "secondValue"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} contains unknown field: ${key}.`);
  }
  if (value.kind !== "predicate") fail(`${label}.kind must be predicate.`);
  const operator = value.operator;
  if (typeof operator !== "string" || !PREDICATE_OPERATOR_SET.has(operator))
    fail(`${label}.operator is not supported.`);
  const typedOperator = operator as PredicateFilter["operator"];
  if (!expressionPredicateOperators(columnType).includes(typedOperator)) {
    fail(`${label}.operator is not available for ${columnType} columns.`);
  }
  if (NULL_PREDICATE_OPERATORS.has(operator)) {
    if (
      Object.prototype.hasOwnProperty.call(value, "value") ||
      Object.prototype.hasOwnProperty.call(value, "secondValue")
    ) {
      fail(`${label} with ${operator} must not contain comparison values.`);
    }
    return { kind: "predicate", operator } as PredicateFilter;
  }
  if (!Object.prototype.hasOwnProperty.call(value, "value")) fail(`${label} requires value.`);
  validatePredicateValue(value.value, `${label}.value`);
  const expectSecond = operator === "between";
  const hasSecond = Object.prototype.hasOwnProperty.call(value, "secondValue");
  if (expectSecond !== hasSecond) fail(`${label} requires secondValue exactly for between.`);
  if (hasSecond) validatePredicateValue(value.secondValue, `${label}.secondValue`);
  return value as unknown as PredicateFilter;
}

function validatePredicateValue(value: unknown, label: string): void {
  if (typeof value === "string") {
    if (value.length > MAX_VIEW_VALUE_TEXT_CHARACTERS || !hasAtMostViewValueTextCodePoints(value)) {
      fail(`${label} exceeds the text limit.`);
    }
    if (hasUnpairedSurrogate(value)) fail(`${label} must contain valid Unicode text.`);
    return;
  }
  if (typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      fail(`${label} must be a finite portable number.`);
    }
    return;
  }
  fail(`${label} must be text, a finite number, or a Boolean.`);
}

function valueTypeName(value: unknown, label: string): ExpressionValueType {
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "string") {
    if (value.length > MAX_VIEW_VALUE_TEXT_CHARACTERS || !hasAtMostViewValueTextCodePoints(value)) {
      fail(`${label} exceeds the text limit.`);
    }
    if (hasUnpairedSurrogate(value)) fail(`${label} must contain valid Unicode text.`);
    return "string";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      fail(`${label} must be a finite portable number.`);
    }
    return "number";
  }
  fail(`${label} must be a finite number, text, Boolean, or null.`);
}

function compatibleTypes(types: readonly ExpressionValueType[], label: string): ExpressionValueType {
  const concrete = types.filter((type) => type !== "null");
  if (concrete.length === 0) fail(`${label} requires at least one typed value.`);
  const first = concrete[0]!;
  if (concrete.some((type) => type !== first)) fail(`${label} must use one compatible result type.`);
  return first;
}

function literalNumber(node: Record<string, unknown>, label: string): number {
  if (node.kind !== "literal" || typeof node.value !== "number") fail(`${label} must be a numeric literal.`);
  if (
    !Number.isFinite(node.value) ||
    Object.is(node.value, -0) ||
    (Number.isInteger(node.value) && !Number.isSafeInteger(node.value))
  ) {
    fail(`${label} must be a finite portable numeric literal.`);
  }
  return node.value;
}

function inferNode(value: unknown, label: string, state: { nodes: number }, depth: number): ExpressionValueType {
  state.nodes += 1;
  if (state.nodes > MAX_EXPRESSION_NODES) fail(`Expression may contain at most ${MAX_EXPRESSION_NODES} nodes.`);
  if (depth > MAX_EXPRESSION_DEPTH) fail(`Expression may be at most ${MAX_EXPRESSION_DEPTH} levels deep.`);
  const kind = isRecord(value) ? value.kind : undefined;
  if (typeof kind !== "string") fail(`${label} must be an expression object with a kind.`);
  switch (kind) {
    case "column": {
      const node = exactRecord(value, ["kind", "column", "columnType"]);
      validateColumnReference(node.column, `${label}.column`);
      if (typeof node.columnType !== "string" || !COLUMN_TYPES.has(node.columnType as ColumnType)) {
        fail(`${label}.columnType is not a supported column type.`);
      }
      const mapped = VALUE_COLUMN_TYPES[node.columnType];
      if (!mapped) {
        fail(
          `${label} column values must be numeric, text, or Boolean; use date, datetime, and duration columns in conditions.`
        );
      }
      return mapped;
    }
    case "literal": {
      const node = exactRecord(value, ["kind", "value"]);
      return valueTypeName(node.value, `${label}.value`);
    }
    case "binary": {
      const node = exactRecord(value, ["kind", "operator", "left", "right"]);
      if (typeof node.operator !== "string" || !FORMULA_OPERATOR_SET.has(node.operator)) {
        fail(`${label}.operator is not supported.`);
      }
      for (const side of ["left", "right"] as const) {
        const type = inferNode(node[side], `${label}.${side}`, state, depth + 1);
        if (type !== "number" && type !== "null") fail(`${label}.${side} must be numeric.`);
      }
      return "number";
    }
    case "call": {
      const node = exactRecord(value, ["kind", "function", "arguments"]);
      if (typeof node.function !== "string" || !CALL_FUNCTION_SET.has(node.function)) {
        fail(`${label}.function is not supported.`);
      }
      if (
        !Array.isArray(node.arguments) ||
        node.arguments.length < 1 ||
        node.arguments.length > MAX_EXPRESSION_CALL_ARGUMENTS
      ) {
        fail(`${label}.arguments must contain between 1 and ${MAX_EXPRESSION_CALL_ARGUMENTS} arguments.`);
      }
      const args = node.arguments as unknown[];
      const argumentTypes = args.map((argument, index) =>
        inferNode(argument, `${label}.arguments[${index}]`, state, depth + 1)
      );
      const argType = (index: number) => argumentTypes[index]!;
      const requireType = (type: ExpressionValueType, allowed: readonly ExpressionValueType[], description: string) => {
        if (!allowed.includes(type)) fail(`${label}.${node.function} ${description}`);
      };
      switch (node.function) {
        case "abs":
        case "log":
        case "sqrt":
          if (args.length !== 1) fail(`${label}.${node.function} requires exactly one argument.`);
          requireType(argType(0), ["number", "null"], "requires a numeric argument.");
          return "number";
        case "round": {
          if (args.length < 1 || args.length > 2) fail(`${label}.round requires one or two arguments.`);
          requireType(argType(0), ["number", "null"], "requires a numeric argument.");
          if (args.length === 2) {
            const digits = literalNumber(args[1] as Record<string, unknown>, `${label}.arguments[1]`);
            if (!Number.isInteger(digits) || digits < 0 || digits > MAX_EXPRESSION_ROUND_DIGITS) {
              fail(`${label}.round digits must be a whole number from 0 to ${MAX_EXPRESSION_ROUND_DIGITS}.`);
            }
          }
          return "number";
        }
        case "clip": {
          if (args.length !== 3) fail(`${label}.clip requires a value, a minimum, and a maximum.`);
          requireType(argType(0), ["number", "null"], "requires a numeric value.");
          const minimum = literalNumber(args[1] as Record<string, unknown>, `${label}.arguments[1]`);
          const maximum = literalNumber(args[2] as Record<string, unknown>, `${label}.arguments[2]`);
          if (minimum > maximum) fail(`${label}.clip minimum must not exceed its maximum.`);
          return "number";
        }
        case "coalesce": {
          if (args.length < 2) fail(`${label}.coalesce requires at least two arguments.`);
          return compatibleTypes(argumentTypes, `${label}.coalesce`);
        }
        case "lower":
        case "upper":
        case "trim":
          if (args.length !== 1) fail(`${label}.${node.function} requires exactly one argument.`);
          requireType(argType(0), ["string", "null"], "requires a text argument.");
          return "string";
        case "length":
          if (args.length !== 1) fail(`${label}.length requires exactly one argument.`);
          requireType(argType(0), ["string", "null"], "requires a text argument.");
          return "number";
        case "concat": {
          if (args.length < 2) fail(`${label}.concat requires at least two arguments.`);
          args.forEach((_, index) => requireType(argType(index), ["string", "null"], "requires text arguments."));
          return "string";
        }
        default:
          return fail(`${label}.function is not supported.`);
      }
    }
    case "condition": {
      const node = exactRecord(value, ["kind", "column", "columnType", "predicate"]);
      validateColumnReference(node.column, `${label}.column`);
      if (typeof node.columnType !== "string" || !COLUMN_TYPES.has(node.columnType as ColumnType)) {
        fail(`${label}.columnType is not a supported column type.`);
      }
      validatePredicate(node.predicate, node.columnType as ColumnType, `${label}.predicate`);
      return "boolean";
    }
    case "logic": {
      const node = exactRecord(value, ["kind", "operator", "operands"]);
      if (node.operator !== "and" && node.operator !== "or" && node.operator !== "not") {
        fail(`${label}.operator must be and, or, or not.`);
      }
      if (
        !Array.isArray(node.operands) ||
        node.operands.length < 1 ||
        node.operands.length > MAX_EXPRESSION_CALL_ARGUMENTS
      ) {
        fail(`${label}.operands must contain between 1 and ${MAX_EXPRESSION_CALL_ARGUMENTS} operands.`);
      }
      if (node.operator === "not" && node.operands.length !== 1) fail(`${label}.not requires exactly one operand.`);
      if (node.operator !== "not" && node.operands.length < 2)
        fail(`${label}.${node.operator} requires at least two operands.`);
      node.operands.forEach((operand, index) => {
        const type = inferNode(operand, `${label}.operands[${index}]`, state, depth + 1);
        if (type !== "boolean" && type !== "null") fail(`${label}.operands[${index}] must be Boolean.`);
      });
      return "boolean";
    }
    case "case": {
      const node = exactRecord(value, ["kind", "branches", "otherwise"]);
      if (
        !Array.isArray(node.branches) ||
        node.branches.length < 1 ||
        node.branches.length > MAX_EXPRESSION_CASE_BRANCHES
      ) {
        fail(`${label}.branches must contain between 1 and ${MAX_EXPRESSION_CASE_BRANCHES} branches.`);
      }
      const resultTypes: ExpressionValueType[] = [];
      node.branches.forEach((branch, index) => {
        const record = exactRecord(branch, ["when", "then"]);
        const whenType = inferNode(record.when, `${label}.branches[${index}].when`, state, depth + 1);
        if (whenType !== "boolean" && whenType !== "null") fail(`${label}.branches[${index}].when must be Boolean.`);
        resultTypes.push(inferNode(record.then, `${label}.branches[${index}].then`, state, depth + 1));
      });
      resultTypes.push(inferNode(node.otherwise, `${label}.otherwise`, state, depth + 1));
      return compatibleTypes(resultTypes, `${label}.case`);
    }
    default:
      fail(`${label} uses unsupported expression kind: ${kind}.`);
  }
}

export function inferExpressionType(node: ExpressionNode): ExpressionValueType {
  return inferNode(node, "expression", { nodes: 0 }, 0);
}

export function validateExpressionParams(params: unknown): ExpressionParams {
  const record = exactRecord(params, ["newColumn", "resultType", "expression"]);
  if (
    typeof record.newColumn !== "string" ||
    record.newColumn.length === 0 ||
    hasUnpairedSurrogate(record.newColumn) ||
    !hasAtMostViewValueTextCodePoints(record.newColumn)
  ) {
    fail("expression.newColumn must be a non-empty Unicode name within the text limit.");
  }
  if (record.resultType !== "float" && record.resultType !== "string" && record.resultType !== "boolean") {
    fail("expression.resultType must be float, string, or boolean.");
  }
  const type = inferNode(record.expression, "expression.expression", { nodes: 0 }, 0);
  const expected = record.resultType === "float" ? "number" : record.resultType;
  if (type !== expected) fail(`expression expression type ${type} does not match resultType ${record.resultType}.`);
  return record as unknown as ExpressionParams;
}

export function expressionParamsError(params: unknown): string | undefined {
  try {
    validateExpressionParams(params);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "Expression parameters are invalid.";
  }
}

export interface ExpressionColumnReference {
  readonly path: string;
  readonly reference: ColumnReference;
  readonly columnType: ColumnType;
}

export function expressionColumnReferences(node: ExpressionNode, path = "expression"): ExpressionColumnReference[] {
  const references: ExpressionColumnReference[] = [];
  const visit = (value: ExpressionNode, currentPath: string) => {
    switch (value.kind) {
      case "column":
      case "condition":
        references.push({ path: currentPath, reference: value.column, columnType: value.columnType });
        return;
      case "binary":
        visit(value.left, `${currentPath}.left`);
        visit(value.right, `${currentPath}.right`);
        return;
      case "call":
        value.arguments.forEach((argument, index) => visit(argument, `${currentPath}.arguments[${index}]`));
        return;
      case "logic":
        value.operands.forEach((operand, index) => visit(operand, `${currentPath}.operands[${index}]`));
        return;
      case "case":
        value.branches.forEach((branch, index) => {
          visit(branch.when, `${currentPath}.branches[${index}].when`);
          visit(branch.then, `${currentPath}.branches[${index}].then`);
        });
        visit(value.otherwise, `${currentPath}.otherwise`);
        return;
      case "literal":
        return;
    }
  };
  visit(node, path);
  return references;
}

export function expressionNodeContainsLineBreak(value: unknown): boolean {
  if (typeof value === "string") return /[\r\n]/u.test(value);
  if (Array.isArray(value)) return value.some(expressionNodeContainsLineBreak);
  if (isRecord(value)) return Object.values(value).some(expressionNodeContainsLineBreak);
  return false;
}
