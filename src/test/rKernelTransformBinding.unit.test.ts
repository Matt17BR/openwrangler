import { describe, expect, it } from "vitest";
import type {
  ByExampleTransformStep,
  CastColumnTransformStep,
  ColumnSchema,
  ConditionalColumnTransformStep,
  DenseRankTransformStep,
  ExpressionNode,
  ExpressionTransformStep,
  MarkDuplicatesTransformStep,
  FillMissingReplacement,
  FillMissingValuesTransformStep,
  FilterRowsTransformStep,
  FormulaTransformStep,
  JoinTablesTransformStep,
  RoundNumberTransformStep,
  SortRowsTransformStep,
  WindowFunctionTransformStep
} from "../shared/protocol";
import {
  bindRByExampleProgram,
  bindRByExampleStep,
  copyFillMissingReplacement,
  isRNumericRoundingStep,
  rTransformStep
} from "../extension/r/rKernelTransformBinding";
import { copyRetainedStep, copyRTransformStep } from "../extension/r/rKernelTransformState";

describe("R kernel transform binding", () => {
  it.each(["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"] as const)(
    "retains the %s Datetime input layout against the current character source",
    (inputFormat) => {
      const step: CastColumnTransformStep = {
        id: "parse",
        kind: "castColumn",
        params: { column: reference(2), dtype: "datetime", inputFormat }
      };
      const bound = rTransformStep(step, schema);
      expect(bound).toEqual(step);
      expect(bound.params).not.toBe(step.params);
      expect(Object.isFrozen(bound.params)).toBe(true);
      expect(() => rTransformStep({ ...step, params: { ...step.params, column: reference(0) } }, schema)).toThrow(
        "character column"
      );
      for (const rawType of ["factor", "ordered factor", "Date", "POSIXct"]) {
        const changed = schema.map((column) => (column.id === reference(2).id ? { ...column, rawType } : column));
        expect(() => rTransformStep(step, changed)).toThrow("character column");
      }
      expect(() =>
        rTransformStep({ ...step, params: { ...step.params, column: { ...reference(2), name: "stale" } } }, schema)
      ).toThrow();
      const ordinary: CastColumnTransformStep = { ...step, params: { column: reference(2), dtype: "datetime" } };
      expect(rTransformStep(ordinary, schema)).toEqual(ordinary);
      expect(rTransformStep(ordinary, schema).params).not.toHaveProperty("inputFormat");
    }
  );

  it("retains append rows with a lookup file or live dataframe variable", () => {
    const fileStep = {
      id: "append-file",
      kind: "appendFile",
      params: { file: { path: "/data/extra.parquet", format: "parquet" } }
    } as const;
    const variableStep = { id: "append-variable", kind: "appendFile", params: { variable: "other_df" } } as const;
    expect(rTransformStep(fileStep, schema)).toEqual(fileStep);
    expect(rTransformStep(variableStep, schema)).toEqual(variableStep);
    expect(rTransformStep(fileStep, schema).params).not.toBe(fileStep.params);
    expect(() =>
      rTransformStep({ ...fileStep, params: { file: { path: "/data/extra.txt", format: "csv" } } }, schema)
    ).toThrow("malformed");
    expect(() => rTransformStep({ ...variableStep, params: { variable: "line\nbreak" } }, schema)).toThrow("malformed");
  });

  it("retains join tables with validated keys, output collisions, and live variables", () => {
    const fileStep: JoinTablesTransformStep = {
      id: "join-file",
      kind: "joinTables",
      params: {
        joinType: "left",
        file: { path: "/data/regions.parquet", format: "parquet" },
        keys: [{ column: reference(2), rightColumn: "region" }],
        columns: [{ rightColumn: "label", newColumn: "region_label" }]
      }
    };
    const variableStep: JoinTablesTransformStep = {
      id: "join-variable",
      kind: "joinTables",
      params: {
        joinType: "semi",
        variable: "other_df",
        keys: [{ column: reference(1), rightColumn: "id" }],
        columns: []
      }
    };
    expect(rTransformStep(fileStep, schema)).toEqual(fileStep);
    expect(rTransformStep(variableStep, schema)).toEqual(variableStep);
    expect(rTransformStep(fileStep, schema).params).not.toBe(fileStep.params);
    expect(copyRetainedStep(fileStep)).toEqual(fileStep);
    expect(copyRTransformStep(fileStep)).toEqual(fileStep);
    expect(() =>
      rTransformStep(
        {
          ...fileStep,
          params: { ...fileStep.params, keys: [{ column: reference(0), rightColumn: "region" }] }
        } as JoinTablesTransformStep,
        schema
      )
    ).toThrow("Join tables can match only text, integer, Boolean, or date keys");
    expect(() =>
      rTransformStep(
        {
          ...fileStep,
          params: {
            ...fileStep.params,
            keys: [
              { column: reference(2), rightColumn: "region" },
              { column: reference(2), rightColumn: "day" }
            ]
          }
        } as JoinTablesTransformStep,
        schema
      )
    ).toThrow("malformed");
    expect(() =>
      rTransformStep(
        { ...fileStep, params: { ...fileStep.params, columns: [{ rightColumn: "label", newColumn: "value" }] } },
        schema
      )
    ).toThrow("already has a column named");
    expect(() =>
      rTransformStep(
        {
          ...fileStep,
          params: { ...fileStep.params, columns: [{ rightColumn: "label", newColumn: "Straße" }] }
        },
        schema.map((column) => (column.id === "r:c:0" ? { ...column, name: "strasse" } : column))
      )
    ).toThrow("already has a column named");
    expect(() =>
      rTransformStep(
        {
          ...fileStep,
          params: {
            ...fileStep.params,
            columns: [{ rightColumn: "label", newColumn: "__open_wrangler_internal_row_id_x" }]
          }
        },
        schema
      )
    ).toThrow("private row-identity prefix");
    expect(() =>
      rTransformStep(
        {
          ...fileStep,
          params: { ...fileStep.params, joinType: "semi", columns: [{ rightColumn: "label", newColumn: "x" }] }
        } as JoinTablesTransformStep,
        schema
      )
    ).toThrow("malformed");
    expect(() =>
      rTransformStep({ ...variableStep, params: { ...variableStep.params, variable: "line\nbreak" } }, schema)
    ).toThrow("malformed");
  });

  it("binds and retains one exact conditional predicate and all typed arms", () => {
    const step: ConditionalColumnTransformStep = {
      id: "condition",
      kind: "conditionalColumn",
      params: {
        column: reference(1),
        columnType: "integer",
        predicate: { kind: "predicate", operator: "equals", value: "9007199254740993" },
        newColumn: "label",
        resultType: "string",
        trueValue: "",
        falseValue: "no",
        missingValue: null
      }
    };
    const bound = rTransformStep(step, schema);
    const copied = copyRetainedStep(step);
    expect(bound).toEqual(step);
    expect(copied).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    if (bound.kind !== "conditionalColumn" || copied.kind !== "conditionalColumn") throw new Error("wrong kind");
    expect(bound.params.column).not.toBe(step.params.column);
    expect(bound.params.predicate).not.toBe(step.params.predicate);
    expect(copied.params.predicate).not.toBe(step.params.predicate);
    expect(Object.isFrozen(bound.params.predicate)).toBe(true);
    expect(() => rTransformStep({ ...step, params: { ...step.params, columnType: "float" } }, schema)).toThrow(
      "declares"
    );
    expect(() =>
      rTransformStep({ ...step, params: { ...step.params, column: { ...reference(1), name: "stale" } } }, schema)
    ).toThrow();
    expect(() => rTransformStep({ ...step, params: { ...step.params, trueValue: "é".repeat(4097) } }, schema)).toThrow(
      "text limit"
    );
    expect(() => rTransformStep({ ...step, params: { ...step.params, resultType: "boolean" } }, schema)).toThrow(
      "malformed"
    );
  });
  it("binds every nested expression reference and rejects stale or oversized definitions", () => {
    const expression: ExpressionNode = {
      kind: "case",
      branches: [
        {
          when: {
            kind: "condition",
            column: reference(0),
            columnType: "float",
            predicate: { kind: "predicate", operator: "gte", value: 1 }
          },
          then: {
            kind: "call",
            function: "round",
            arguments: [
              { kind: "column", column: reference(0), columnType: "float" },
              { kind: "literal", value: 2 }
            ]
          }
        }
      ],
      otherwise: { kind: "literal", value: 0 }
    };
    const step: ExpressionTransformStep = {
      id: "expression",
      kind: "expression",
      params: { newColumn: "score", resultType: "float", expression }
    };
    const bound = rTransformStep(step, schema);
    const copied = copyRetainedStep(step);
    expect(bound).toEqual(step);
    expect(copied).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    if (bound.kind !== "expression") throw new Error("wrong kind");
    expect(bound.params.expression).not.toBe(step.params.expression);
    expect(Object.isFrozen(bound.params)).toBe(true);
    expect(Object.isFrozen(bound.params.expression)).toBe(true);
    expect(() =>
      rTransformStep(
        {
          ...step,
          params: {
            ...step.params,
            expression: {
              ...expression,
              branches: [
                {
                  ...expression.branches[0],
                  when: {
                    kind: "condition",
                    column: reference(0),
                    columnType: "integer",
                    predicate: { kind: "predicate", operator: "gte", value: 1 }
                  }
                }
              ]
            } as ExpressionNode
          }
        },
        schema
      )
    ).toThrow("declares");
    expect(() =>
      rTransformStep(
        {
          ...step,
          params: {
            ...step.params,
            expression: {
              ...expression,
              branches: [
                {
                  ...expression.branches[0],
                  then: { kind: "column", column: { ...reference(0), name: "stale" }, columnType: "float" }
                }
              ]
            } as ExpressionNode
          }
        },
        schema
      )
    ).toThrow();
    for (const params of [
      { ...step.params, newColumn: "value" },
      { ...step.params, newColumn: "__open_wrangler_internal_row_id_x" },
      { ...step.params, newColumn: "x".repeat(1025) },
      { ...step.params, expression: { kind: "literal", value: "é".repeat(4097) } as ExpressionNode },
      {
        ...step.params,
        expression: {
          kind: "condition",
          column: reference(2),
          columnType: "string",
          predicate: { kind: "predicate", operator: "equals", value: "é".repeat(4097) }
        } as ExpressionNode
      }
    ]) {
      expect(() => rTransformStep({ ...step, params }, schema)).toThrow();
    }
  });
  it("binds duplicate comparisons by exact identity and copies the command independently", () => {
    const step: MarkDuplicatesTransformStep = {
      id: "mark",
      kind: "markDuplicates",
      params: { columns: [reference(0), reference(1)], newColumn: "flag" }
    };
    const bound = rTransformStep(step, schema);
    const retained = copyRetainedStep(step);
    expect(bound).toEqual(step);
    expect(retained).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    expect(bound.params).not.toBe(step.params);
    if (bound.kind !== "markDuplicates" || retained.kind !== "markDuplicates") throw new Error("wrong operation");
    expect(bound.params.columns[0]).not.toBe(step.params.columns[0]);
    expect(retained.params.columns).not.toBe(step.params.columns);
    expect(Object.isFrozen(bound.params.columns[0])).toBe(true);
    expect(() =>
      rTransformStep({ ...step, params: { ...step.params, columns: [reference(0), reference(0)] } }, schema)
    ).toThrow();
    expect(() =>
      rTransformStep({ ...step, params: { ...step.params, columns: [{ id: reference(0).id, name: "stale" }] } }, schema)
    ).toThrow();
  });
  it("retains a Dense Rank command and its exact reference in independent immutable copies", () => {
    const step: DenseRankTransformStep = {
      id: "rank",
      kind: "denseRank",
      params: { column: reference(0), direction: "desc", newColumn: "rank" }
    };
    const bound = rTransformStep(step, schema);
    const copied = copyRetainedStep(step);
    expect(bound).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    expect(copied).toEqual(step);
    expect(bound.params).not.toBe(step.params);
    expect(copied.params).not.toBe(step.params);
    expect(Object.isFrozen(bound.params)).toBe(true);
    expect(isRNumericRoundingStep(step)).toBe(false);
  });
  it("retains a Window Function command and rejects stale, incompatible, or colliding references", () => {
    const step: WindowFunctionTransformStep = {
      id: "window",
      kind: "windowFunction",
      params: {
        function: "rolling_mean",
        partitionBy: [reference(2)],
        orderBy: [{ column: reference(1), direction: "asc", nulls: "last" }],
        column: reference(0),
        window: 3,
        newColumn: "rolling"
      }
    };
    const bound = rTransformStep(step, schema);
    expect(bound).toEqual(step);
    expect(bound.params).not.toBe(step.params);
    expect(copyRetainedStep(step)).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    expect(Object.isFrozen(bound.params)).toBe(true);
    expect(
      rTransformStep(
        {
          id: "lag",
          kind: "windowFunction",
          params: {
            function: "lag",
            partitionBy: [],
            orderBy: [],
            column: reference(2),
            offset: 1,
            newColumn: "previous"
          }
        },
        schema
      )
    ).toMatchObject({ kind: "windowFunction", params: { column: reference(2), offset: 1 } });
    expect(() =>
      rTransformStep(
        {
          ...step,
          params: { ...step.params, column: reference(2) }
        },
        schema
      )
    ).toThrow("requires a numeric column");
    expect(() =>
      rTransformStep(
        { ...step, params: { ...step.params, partitionBy: [reference(2), { ...reference(2), name: "stale" }] } },
        schema
      )
    ).toThrow();
    expect(() => rTransformStep({ ...step, params: { ...step.params, newColumn: "group" } }, schema)).toThrow(
      "already exists"
    );
    expect(() =>
      rTransformStep(
        { ...step, params: { ...step.params, newColumn: "__open_wrangler_internal_row_id_window" } },
        schema
      )
    ).toThrow("reserved private row-identity prefix");
    expect(() =>
      rTransformStep(
        {
          id: "ranking",
          kind: "windowFunction",
          params: {
            function: "row_number",
            partitionBy: [],
            orderBy: [],
            column: reference(0),
            newColumn: "rn"
          }
        },
        schema
      )
    ).toThrow("malformed");
  });
  it("retains Formula integer text through binding and public plan copies", () => {
    for (const value of ["1152921504606846976", "1267650600228229401496703205376", 2 ** 60, 0.5]) {
      const step: FormulaTransformStep = {
        id: "literal",
        kind: "formula",
        params: { leftColumn: reference(0), operator: "add", value, newColumn: "result" }
      };
      const bound = rTransformStep(step, schema);
      expect(bound).toEqual(step);
      expect(copyRTransformStep(step)).toEqual(step);
      expect(copyRetainedStep(step)).toEqual(step);
      expect(JSON.parse(JSON.stringify(copyRetainedStep(step))).params.value).toBe(value);
      expect(Object.isFrozen(bound.params)).toBe(true);
    }
  });

  it("retains chained Formula terms and exact literals through binding and public plan copies", () => {
    const step: FormulaTransformStep = {
      id: "chain",
      kind: "formula",
      params: {
        leftColumn: reference(0),
        newColumn: "result",
        terms: [
          { operator: "subtract", value: "1152921504606846976" },
          { operator: "multiply", rightColumn: reference(1) },
          { operator: "divide", value: 2 }
        ]
      }
    };
    const bound = rTransformStep(step, schema);
    expect(bound).toEqual(step);
    expect(copyRTransformStep(step)).toEqual(step);
    expect(copyRetainedStep(step)).toEqual(step);
    expect(JSON.parse(JSON.stringify(copyRetainedStep(step))).params.terms[0].value).toBe("1152921504606846976");
    expect(Object.isFrozen(bound.params)).toBe(true);
    if (bound.kind !== "formula" || !("terms" in bound.params) || bound.params.terms === undefined) {
      throw new Error("wrong Formula shape");
    }
    expect(bound.params.terms).not.toBe(step.params.terms);
    expect(Object.isFrozen(bound.params.terms)).toBe(true);
    expect(Object.isFrozen(bound.params.terms[0])).toBe(true);
  });

  it("binds viewing-independent sort and filter steps to frozen stable identities", () => {
    const sort: SortRowsTransformStep = {
      id: "sort",
      kind: "sortRows",
      params: { rules: [{ column: reference(2), direction: "desc", nulls: "last" }] }
    };
    const filter: FilterRowsTransformStep = {
      id: "filter",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: reference(0),
              type: "float",
              predicates: [{ kind: "predicate", operator: "gt", value: 1 }]
            }
          ],
          sort: []
        }
      }
    };

    expect(rTransformStep(sort, schema)).toEqual({
      id: "sort",
      kind: "sortRows",
      params: { rules: [{ column: reference(2), direction: "desc", nulls: "last" }] }
    });
    const boundFilter = rTransformStep(filter, schema);
    expect(boundFilter).toEqual({
      id: "filter",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: reference(0),
              type: "float",
              predicates: [{ kind: "predicate", operator: "gt", value: 1 }]
            }
          ],
          sort: []
        }
      }
    });
    expect(Object.isFrozen(boundFilter)).toBe(true);
    expect(Object.isFrozen(boundFilter.params)).toBe(true);
  });

  it("fails closed on repeated, stale, and private row-reduction columns", () => {
    expect(() =>
      rTransformStep(
        {
          id: "dedupe",
          kind: "dropDuplicates",
          params: { columns: [reference(1), reference(1)] }
        },
        schema
      )
    ).toThrow("same R column more than once");
    expect(() =>
      rTransformStep(
        { id: "missing", kind: "dropMissingRows", params: { columns: [{ id: "stale", name: "group" }] } },
        schema
      )
    ).toThrow("no longer matches");
    const privateColumn: ColumnSchema = {
      ...schema[0]!,
      id: "private",
      name: "__open_wrangler_internal_row_id_1"
    };
    expect(() =>
      rTransformStep(
        {
          id: "private-drop",
          kind: "dropMissingRows",
          params: { columns: [{ id: privateColumn.id, name: privateColumn.name }] }
        },
        [privateColumn]
      )
    ).toThrow("reserved private row-identity");
  });

  it("deep-copies and freezes structured fill replacements before transport", () => {
    const replacement: FillMissingReplacement = {
      kind: "directional",
      direction: "forward",
      orderBy: [{ column: reference(2), direction: "asc", nulls: "last" }],
      maxGap: 3
    };
    const copied = copyFillMissingReplacement(replacement);
    expect(copied).toEqual(replacement);
    expect(copied).not.toBe(replacement);
    if (copied.kind !== "directional") throw new Error("Expected directional replacement.");
    expect(copied.orderBy).not.toBe(replacement.orderBy);
    expect(copied.orderBy[0]?.column).not.toBe(replacement.orderBy[0]?.column);

    const step: FillMissingValuesTransformStep = {
      id: "fill",
      kind: "fillMissingValues",
      params: { column: reference(0), replacement }
    };
    const bound = rTransformStep(step, schema);
    expect(bound).toEqual({
      id: "fill",
      kind: "fillMissingValues",
      params: { column: reference(0), replacement }
    });
    expect(Object.isFrozen(bound)).toBe(true);
    expect(Object.isFrozen(bound.params)).toBe(true);
    if (bound.kind !== "fillMissingValues" || bound.params.replacement.kind !== "directional") {
      throw new Error("Expected bound directional replacement.");
    }
    expect(Object.isFrozen(bound.params.replacement.orderBy)).toBe(true);
  });

  it("normalizes bounded by-example sources, examples, and programs", () => {
    const step: ByExampleTransformStep = {
      id: "by-example",
      kind: "byExample",
      params: {
        sourceColumns: [reference(1)],
        newColumn: "count_copy",
        examples: [
          { inputs: [1], output: 1 },
          { inputs: [2], output: 2 }
        ],
        program: { kind: "column", column: reference(1) }
      }
    };
    const bound = bindRByExampleStep(step, schema);
    expect(bound).toEqual(step);
    expect(bound).not.toBe(step);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(Object.isFrozen(bound.params.sourceColumns)).toBe(true);
    expect(Object.isFrozen(bound.params.examples)).toBe(true);
    expect(Object.isFrozen(bound.params.program)).toBe(true);

    expect(() =>
      bindRByExampleStep({ ...step, params: { ...step.params, sourceColumns: [reference(1), reference(1)] } }, schema)
    ).toThrow("malformed or exceed their bounded public contract");
    expect(() =>
      bindRByExampleStep(
        { ...step, params: { ...step.params, newColumn: "__open_wrangler_internal_row_id_output" } },
        schema
      )
    ).toThrow("reserved private namespace");
  });

  it("rejects nonportable by-example programs before native dispatch", () => {
    const sourceById = new Map(schema.map((column) => [column.id, column]));
    const selected = new Set(["r:c:2"]);
    expect(() =>
      bindRByExampleProgram(
        {
          kind: "concat",
          parts: [
            { kind: "column", column: reference(2) },
            { kind: "literal", value: true }
          ]
        },
        sourceById,
        selected
      )
    ).toThrow("concat operands must be string, integer, or date");
    expect(() =>
      bindRByExampleProgram({ kind: "literal", value: Number.MAX_SAFE_INTEGER + 1 }, sourceById, selected)
    ).toThrow("outside the safe integer range");
  });

  it("owns the exact numeric-rounding discriminator and transport shape", () => {
    const step: RoundNumberTransformStep = {
      id: "round",
      kind: "roundNumber",
      params: { column: reference(0), decimals: 2, newColumn: "rounded" }
    };
    expect(isRNumericRoundingStep(step)).toBe(true);
    expect(
      isRNumericRoundingStep({ id: "clone", kind: "cloneColumn", params: { column: reference(0), newName: "x" } })
    ).toBe(false);
    expect(rTransformStep(step, schema)).toEqual({
      id: "round",
      kind: "roundNumber",
      params: { column: reference(0), decimals: 2, newColumn: "rounded" }
    });
  });
});

function reference(position: number): { id: string; name: string } {
  const column = schema[position] as ColumnSchema;
  return { id: column.id, name: column.name };
}

const schema = Object.freeze([
  Object.freeze({ id: "r:c:0", name: "value", position: 0, rawType: "double", type: "float" as const, nullable: true }),
  Object.freeze({
    id: "r:c:1",
    name: "count",
    position: 1,
    rawType: "integer64",
    type: "integer" as const,
    nullable: true
  }),
  Object.freeze({
    id: "r:c:2",
    name: "group",
    position: 2,
    rawType: "character",
    type: "string" as const,
    nullable: false
  })
]);
