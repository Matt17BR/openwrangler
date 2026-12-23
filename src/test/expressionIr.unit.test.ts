import { describe, expect, it } from "vitest";
import {
  EXPRESSION_IR_VERSION,
  datetimeClause,
  filterClause,
  formulaExpression,
  predicateClause,
  textClause,
  windowClause
} from "../shared/expressionIr";
import { operationCatalog } from "../shared/operationCatalog.generated";
import { operationParameterSpecs } from "../shared/operationParameterSpecs.generated";

const reference = { id: "c:source:0", name: "amount" };
const rightReference = { id: "c:source:1", name: "tax" };

describe("shared expression IR", () => {
  it("lowers legacy and chained formulas to one left-to-right binary representation", () => {
    const legacy = formulaExpression({
      leftColumn: reference,
      operator: "add",
      value: 2,
      newColumn: "total"
    } as never);
    expect(legacy).toEqual({
      kind: "formula",
      version: EXPRESSION_IR_VERSION,
      left: { kind: "column", reference },
      steps: [
        {
          kind: "binary",
          operator: "add",
          right: { kind: "literal", value: 2 }
        }
      ]
    });

    const chained = formulaExpression({
      leftColumn: reference,
      newColumn: "total",
      terms: [
        { operator: "add", rightColumn: rightReference },
        { operator: "multiply", value: 3 }
      ]
    } as never);
    expect(chained.steps.map(({ operator, right }) => ({ operator, kind: right.kind }))).toEqual([
      { operator: "add", kind: "column" },
      { operator: "multiply", kind: "literal" }
    ]);
  });

  it("normalizes predicate, filter, text, datetime, and window clauses without engine-specific code", () => {
    expect(predicateClause({ kind: "predicate", operator: "between", value: 1, secondValue: 3 })).toEqual({
      kind: "predicate",
      operator: "between",
      value: 1,
      secondValue: 3
    });
    expect(predicateClause({ kind: "predicate", operator: "isNull" })).toEqual({
      kind: "predicate",
      operator: "isNull"
    });
    expect(() => predicateClause({ kind: "predicate", operator: "between", value: 1 } as never)).toThrow("secondValue");

    const filter = filterClause({
      logic: "or",
      filters: [
        {
          column: "amount",
          type: "integer",
          logic: "and",
          predicates: [{ kind: "predicate", operator: "gt", value: "5" }]
        }
      ],
      sort: []
    } as never);
    expect(filter.kind).toBe("filter");
    expect(filter.filters[0]?.predicates[0]).toEqual({
      kind: "predicate",
      operator: "gt",
      value: "5"
    });

    expect(textClause("lowerText", { column: reference, newColumn: "lower" })).toMatchObject({
      kind: "text",
      operation: "lowerText",
      input: { kind: "column", reference },
      output: "lower"
    });
    expect(datetimeClause("extractDatetimePart", { column: reference, part: "month" })).toMatchObject({
      kind: "datetime",
      operation: "extractDatetimePart",
      part: "month"
    });
    expect(
      datetimeClause("dateDiff", {
        startColumn: reference,
        endColumn: rightReference,
        unit: "hour",
        newColumn: "gap"
      })
    ).toMatchObject({
      kind: "datetime",
      operation: "dateDiff",
      input: { kind: "column", reference },
      endInput: { kind: "column", reference: rightReference },
      unit: "hour",
      output: "gap"
    });
    expect(() => datetimeClause("dateDiff", { startColumn: reference, unit: "hour", newColumn: "gap" })).toThrow(
      "start and end column references"
    );
    expect(
      windowClause({
        function: "rolling_mean",
        partitionBy: [reference],
        orderBy: [{ column: rightReference, direction: "asc" }],
        column: reference,
        window: 3,
        newColumn: "rolling"
      })
    ).toMatchObject({
      kind: "window",
      function: "rolling_mean",
      partitionBy: [{ kind: "column", reference }],
      column: reference,
      window: 3,
      output: "rolling"
    });
  });

  it("publishes parameter and column type metadata from the canonical operation catalog", () => {
    expect(operationCatalog).toHaveLength(52);
    const formula = operationCatalog.find(({ kind }) => kind === "formula");
    expect(formula).toMatchObject({
      kind: "formula",
      referenceFields: ["leftColumn", "rightColumn"],
      columnTypes: ["integer", "float", "decimal"]
    });
    expect(operationParameterSpecs.formula.find(({ name }) => name === "terms")).toMatchObject({
      kind: "array",
      minItems: 1,
      maxItems: 8
    });
    const select = operationCatalog.find(({ kind }) => kind === "selectColumns");
    expect(select?.referenceListFields).toEqual(["columns"]);
    expect(Object.isFrozen(operationParameterSpecs)).toBe(true);
    for (const operation of operationCatalog) {
      expect(Object.isFrozen(operation.columnTypes)).toBe(true);
      expect(Object.isFrozen(operationParameterSpecs[operation.kind])).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(operation, "parameterSpecs")).toBe(false);
      expect(operation.description.length).toBeGreaterThan(0);
      expect(operation.icon.length).toBeGreaterThan(0);
    }
  });
});
