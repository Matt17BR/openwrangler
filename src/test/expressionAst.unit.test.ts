import { describe, expect, it } from "vitest";
import {
  expressionColumnReferences,
  ExpressionAstError,
  expressionNodeContainsLineBreak,
  expressionParamsError,
  expressionPredicateOperators,
  inferExpressionType,
  MAX_EXPRESSION_CASE_BRANCHES,
  MAX_EXPRESSION_CALL_ARGUMENTS,
  MAX_EXPRESSION_DEPTH,
  MAX_EXPRESSION_NODES,
  validateExpressionParams
} from "../shared/expressionAst";
import type { ColumnReference, ExpressionNode, ExpressionParams, PredicateFilter } from "../shared/protocol";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS } from "../shared/viewValueLimits";

const amount = { id: "c:amount", name: "amount" } as const;
const label = { id: "c:label", name: "label" } as const;
const flag = { id: "c:flag", name: "flag" } as const;
const day = { id: "c:day", name: "day" } as const;

function literal(value: string | number | boolean | null): ExpressionNode {
  return { kind: "literal", value };
}

function column(reference: ColumnReference, columnType: "float" | "string" | "boolean" | "date"): ExpressionNode {
  return { kind: "column", column: reference, columnType };
}

function condition(
  reference: ColumnReference,
  columnType: "float" | "string" | "boolean" | "date",
  operator: PredicateFilter["operator"],
  values: { value?: string | number | boolean; secondValue?: string | number | boolean } = {}
): ExpressionNode {
  return {
    kind: "condition",
    column: reference,
    columnType,
    predicate: { kind: "predicate", operator, ...values } as PredicateFilter
  };
}

function call(functionName: string, ...arguments_: ExpressionNode[]): ExpressionNode {
  return { kind: "call", function: functionName, arguments: arguments_ } as ExpressionNode;
}

function binary(operator: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode {
  return { kind: "binary", operator, left, right } as ExpressionNode;
}

function params(expression: ExpressionNode, resultType: ExpressionParams["resultType"] = "float"): ExpressionParams {
  return { newColumn: "result", resultType, expression };
}

describe("shared structured expression AST", () => {
  it("validates and infers typed calculations, calls, conditions, logic, and multi-branch CASE WHEN", () => {
    const expression: ExpressionNode = {
      kind: "case",
      branches: [
        {
          when: condition(day, "date", "gte", { value: "2026-01-01" }),
          then: call("round", call("clip", call("abs", column(amount, "float")), literal(0), literal(100)), literal(2))
        },
        {
          when: {
            kind: "logic",
            operator: "and",
            operands: [
              condition(label, "string", "contains", { value: "north" }),
              condition(flag, "boolean", "equals", { value: true }),
              {
                kind: "logic",
                operator: "not",
                operands: [condition(amount, "float", "isNaN")]
              }
            ]
          },
          then: call("coalesce", column(amount, "float"), call("sqrt", call("log", literal(4))), literal(0))
        }
      ],
      otherwise: literal(null)
    };
    expect(inferExpressionType(expression)).toBe("number");
    expect(validateExpressionParams(params(expression))).toEqual(params(expression));
    expect(
      inferExpressionType(
        call("concat", call("upper", call("trim", column(label, "string"))), literal("!"), call("lower", literal("OK")))
      )
    ).toBe("string");
    expect(inferExpressionType(call("length", column(label, "string")))).toBe("number");
    expect(
      inferExpressionType(condition(day, "date", "between", { value: "2026-01-01", secondValue: "2026-12-31" }))
    ).toBe("boolean");
    expect(inferExpressionType(call("coalesce", literal(null), literal(true)))).toBe("boolean");
    expect(expressionParamsError(params(expression))).toBeUndefined();
  });

  it("collects every nested column reference with its path and declared type", () => {
    const expression: ExpressionNode = {
      kind: "case",
      branches: [
        {
          when: {
            kind: "logic",
            operator: "or",
            operands: [condition(day, "date", "isNull"), condition(label, "string", "equals", { value: "a" })]
          },
          then: call("abs", column(amount, "float"))
        }
      ],
      otherwise: {
        kind: "logic",
        operator: "not",
        operands: [condition(flag, "boolean", "equals", { value: false })]
      }
    };
    expect(expressionColumnReferences(expression)).toEqual([
      { path: "expression.branches[0].when.operands[0]", reference: day, columnType: "date" },
      { path: "expression.branches[0].when.operands[1]", reference: label, columnType: "string" },
      { path: "expression.branches[0].then.arguments[0]", reference: amount, columnType: "float" },
      { path: "expression.otherwise.operands[0]", reference: flag, columnType: "boolean" }
    ]);
  });

  it("exposes predicate operators only for compatible column types", () => {
    expect(expressionPredicateOperators("date")).toContain("between");
    expect(expressionPredicateOperators("date")).not.toContain("contains");
    expect(expressionPredicateOperators("float")).toContain("isNaN");
    expect(expressionPredicateOperators("decimal")).not.toContain("isNaN");
    expect(expressionPredicateOperators("boolean")).toEqual(["equals", "notEquals", "isNull", "isNotNull"]);
    expect(expressionPredicateOperators("list")).toEqual(["isNull", "isNotNull"]);
  });

  it.each([
    [{ ...params(literal(1)), newColumn: "" }, "non-empty"],
    [{ ...params(literal(1)), newColumn: "x".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS + 1) }, "text limit"],
    [{ ...params(literal(1)), newColumn: "\ud800" }, "Unicode"],
    [{ ...params(literal(1)), resultType: "integer" }, "resultType"],
    [{ ...params(literal(1)), extra: true }, "unknown field"],
    [params(literal(1), "boolean"), "does not match resultType"],
    [params({ kind: "unknown" } as unknown as ExpressionNode), "unsupported expression kind"],
    [params(column(day, "date")), "numeric, text, or Boolean"],
    [params(literal(Number.MAX_SAFE_INTEGER + 1)), "finite portable number"],
    [params(literal(-0)), "finite portable number"]
  ])("rejects malformed expression parameters: %j", (invalid, message) => {
    expect(() => validateExpressionParams(invalid)).toThrow(message);
  });

  it("rejects incompatible calls, predicates, logic, and branch result types", () => {
    const invalid: [ExpressionNode, string, ExpressionParams["resultType"]?][] = [
      [call("abs"), "between 1 and 8 arguments"],
      [call("abs", literal(1), literal(2)), "exactly one argument"],
      [call("abs", literal("x")), "numeric argument"],
      [call("round", literal(1), literal(13)), "whole number from 0 to 12"],
      [call("round", literal(1), literal(1.5)), "whole number from 0 to 12"],
      [call("round", literal(1), literal(Number.MAX_SAFE_INTEGER + 1)), "finite portable number"],
      [call("round", literal(1), column(amount, "float")), "numeric literal"],
      [call("clip", literal(1), literal(5), literal(2)), "minimum must not exceed"],
      [call("coalesce", literal(1), literal("x")), "compatible result type"],
      [call("coalesce", literal(null), literal(null)), "at least one typed value"],
      [call("lower", literal(1)), "text argument", "string"],
      [call("concat", literal("only")), "at least two arguments", "string"],
      [call("unknown", literal(1)), "not supported"],
      [condition(day, "date", "isNaN"), "not available for date", "boolean"],
      [condition(amount, "float", "isNull", { value: 1 }), "must not contain comparison values", "boolean"],
      [
        condition(label, "string", "equals", { value: "x".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS + 1) }),
        "text limit",
        "boolean"
      ],
      [
        condition(amount, "float", "equals", { value: Number.MAX_SAFE_INTEGER + 1 }),
        "finite portable number",
        "boolean"
      ],
      [condition(amount, "float", "between", { value: 1 }), "requires secondValue", "boolean"],
      [{ kind: "logic", operator: "not", operands: [literal(true), literal(false)] }, "exactly one operand", "boolean"],
      [{ kind: "logic", operator: "and", operands: [literal(true)] }, "at least two operands", "boolean"],
      [{ kind: "logic", operator: "and", operands: [literal(true), literal(1)] }, "must be Boolean", "boolean"],
      [{ kind: "case", branches: [], otherwise: literal(1) } as unknown as ExpressionNode, "between 1 and 16 branches"],
      [
        {
          kind: "case",
          branches: Array.from({ length: MAX_EXPRESSION_CASE_BRANCHES + 1 }, () => ({
            when: literal(true),
            then: literal(1)
          })),
          otherwise: literal(0)
        } as unknown as ExpressionNode,
        "between 1 and 16 branches"
      ],
      [
        { kind: "case", branches: [{ when: literal(1), then: literal(1) }], otherwise: literal(0) },
        "when must be Boolean"
      ],
      [
        { kind: "case", branches: [{ when: literal(true), then: literal(1) }], otherwise: literal("x") },
        "compatible result type"
      ],
      [
        { kind: "case", branches: [{ when: literal(true), then: literal(null) }], otherwise: literal(null) },
        "at least one typed value"
      ],
      [
        {
          kind: "case",
          branches: [{ when: literal(true), then: literal(1), extra: true }] as never,
          otherwise: literal(0)
        },
        "unknown field"
      ]
    ];
    for (const [expression, message, resultType] of invalid) {
      expect(() => validateExpressionParams(params(expression, resultType))).toThrow(message);
    }
  });

  it("enforces AST node, depth, call, logic, and branch bounds", () => {
    let deep = literal(1);
    for (let index = 0; index < MAX_EXPRESSION_DEPTH; index += 1) deep = binary("add", deep, literal(1));
    expect(() => validateExpressionParams(params(deep))).not.toThrow();
    expect(() => validateExpressionParams(params(binary("add", deep, literal(1))))).toThrow("at most 16 levels deep");

    const wideCase: ExpressionNode = {
      kind: "case",
      branches: Array.from({ length: MAX_EXPRESSION_CASE_BRANCHES }, () => ({
        when: condition(amount, "float", "isNotNull"),
        then: call("coalesce", literal(1), literal(2))
      })) as unknown as Extract<ExpressionNode, { kind: "case" }>["branches"],
      otherwise: literal(0)
    };
    expect(() => validateExpressionParams(params(wideCase))).toThrow(`at most ${MAX_EXPRESSION_NODES} nodes`);
    expect(() =>
      validateExpressionParams(
        params(call("coalesce", ...Array.from({ length: MAX_EXPRESSION_CALL_ARGUMENTS + 1 }, () => literal(1))))
      )
    ).toThrow("between 1 and 8 arguments");
    expect(() =>
      validateExpressionParams(params({ kind: "logic", operator: "unknown", operands: [literal(true)] } as never))
    ).toThrow("must be and, or, or not");
  });

  it("detects line breaks inside expression values for lossless saved-step editing", () => {
    expect(expressionNodeContainsLineBreak(params(literal("a\nb")))).toBe(true);
    expect(expressionNodeContainsLineBreak(params(call("concat", literal("a"), literal("b"))))).toBe(false);
  });

  it("exposes validation failures as typed AST errors", () => {
    try {
      validateExpressionParams({});
      throw new Error("expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ExpressionAstError);
    }
    expect(expressionParamsError({})).toContain("missing required field");
  });
});
