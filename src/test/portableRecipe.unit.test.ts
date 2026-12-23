import { describe, expect, it } from "vitest";
import type { ColumnSchema, TransformStep } from "../shared/protocol";
import {
  bindPortableRecipe,
  createPortableRecipe,
  decodePortableRecipe,
  decodePortableRecipeText,
  decodeRecipeParameters,
  formatRecipeParameterValue,
  MAX_PORTABLE_RECIPE_PARAMETERS,
  parseRecipeParameterInput,
  serializePortableRecipe,
  type PortableRecipeFile
} from "../shared/portableRecipe";
import { decodeRecipePlan } from "../shared/recipes";

const schema: ColumnSchema[] = [
  { id: "c:date", name: "order_date", position: 0, rawType: "Date", type: "date", nullable: true },
  { id: "c:region", name: "region", position: 1, rawType: "String", type: "string", nullable: true },
  { id: "c:amount", name: "amount", position: 2, rawType: "Float64", type: "float", nullable: true }
];

const portableRecipe: PortableRecipeFile = {
  version: 1,
  backend: "polars",
  sourceSchema: schema,
  parameters: [
    { name: "min_date", type: "date", default: "2026-01-01", description: "Earliest order date" },
    { name: "region", type: "string" },
    { name: "threshold", type: "number", default: 100 }
  ],
  steps: [
    {
      id: "filter-date",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: { id: "c:date", name: "order_date" },
              type: "date",
              predicates: [{ kind: "predicate", operator: "gte", value: { $parameter: "min_date" } }]
            }
          ],
          sort: []
        }
      }
    },
    {
      id: "filter-region",
      kind: "filterRows",
      params: {
        filterModel: {
          filters: [
            {
              column: { id: "c:region", name: "region" },
              type: "string",
              predicates: [{ kind: "predicate", operator: "equals", value: { $parameter: "region" } }]
            }
          ],
          sort: []
        }
      }
    },
    {
      id: "adjust-amount",
      kind: "formula",
      params: {
        leftColumn: { id: "c:amount", name: "amount" },
        operator: "add",
        value: { $parameter: "threshold" },
        newColumn: "adjusted"
      }
    }
  ]
};

describe("portable recipe files", () => {
  it("round-trips a validated parameterized recipe with strict JSON", () => {
    const serialized = serializePortableRecipe(portableRecipe);
    const parsed = decodePortableRecipeText(serialized);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.recipe).toEqual(portableRecipe);
    expect(serialized).toBe(`${JSON.stringify(portableRecipe, null, 2)}\n`);
    expect(decodedPlan(parsed.recipe)).toBeUndefined();
  });

  it("binds typed parameters and validates the resulting concrete plan", () => {
    const bound = bindPortableRecipe(portableRecipe, {
      min_date: "2026-02-15",
      region: "emea",
      threshold: 12.5
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.plan.backend).toBe("polars");
    expect(bound.plan.steps).toEqual([
      expect.objectContaining({
        id: "filter-date",
        params: expect.objectContaining({
          filterModel: expect.objectContaining({
            filters: [
              expect.objectContaining({
                predicates: [{ kind: "predicate", operator: "gte", value: "2026-02-15" }]
              })
            ]
          })
        })
      }),
      expect.objectContaining({
        id: "filter-region",
        params: expect.objectContaining({
          filterModel: expect.objectContaining({
            filters: [
              expect.objectContaining({
                predicates: [{ kind: "predicate", operator: "equals", value: "emea" }]
              })
            ]
          })
        })
      }),
      expect.objectContaining({
        id: "adjust-amount",
        params: expect.objectContaining({ value: 12.5 })
      })
    ]);
    expect(decodeRecipePlan(bound.plan)).toEqual(bound.plan);
    expect(portableRecipe.steps[0]).toMatchObject({
      params: { filterModel: { filters: [{ predicates: [{ value: { $parameter: "min_date" } }] }] } }
    });
  });

  it("uses defaults when bindings omit parameters and rejects missing or invalid values", () => {
    const withDefaults = bindPortableRecipe(portableRecipe, { region: "apac" });
    expect(withDefaults.ok).toBe(true);
    if (withDefaults.ok) {
      expect(withDefaults.plan.steps[0]).toEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            filterModel: expect.objectContaining({
              filters: [
                expect.objectContaining({ predicates: [{ kind: "predicate", operator: "gte", value: "2026-01-01" }] })
              ]
            })
          })
        })
      );
    }
    expect(bindPortableRecipe(portableRecipe, {})).toMatchObject({
      ok: false,
      message: "Recipe parameter “region” requires a value."
    });
    expect(bindPortableRecipe(portableRecipe, { region: "emea", extra: true })).toMatchObject({
      ok: false,
      message: "Unknown recipe parameter “extra”."
    });
    expect(bindPortableRecipe(portableRecipe, { region: "emea", min_date: "2026-02-30" })).toMatchObject({
      ok: false,
      message: "Recipe parameter “min_date” must be a valid date."
    });
    expect(bindPortableRecipe(portableRecipe, { region: 7 })).toMatchObject({ ok: false });
  });

  it("rejects invalid parameter values when they do not produce a strict step", () => {
    const invalidStepRecipe: PortableRecipeFile = {
      version: 1,
      backend: "pandas",
      sourceSchema: schema,
      parameters: [{ name: "count", type: "integer" }],
      steps: [
        {
          id: "slice",
          kind: "sliceRows",
          params: { mode: "first", count: { $parameter: "count" } }
        }
      ]
    };
    expect(bindPortableRecipe(invalidStepRecipe, { count: 5 }).ok).toBe(true);
    expect(bindPortableRecipe(invalidStepRecipe, { count: -1 })).toMatchObject({
      ok: false,
      message: "The parameter values do not produce a valid cleaning plan for this recipe."
    });
  });

  it("enforces typed scalar slots for placeholders", () => {
    const stringThreshold: PortableRecipeFile = {
      ...portableRecipe,
      parameters: [
        { name: "min_date", type: "date" },
        { name: "region", type: "string" },
        { name: "threshold", type: "string" }
      ]
    };
    expect(decodePortableRecipe(stringThreshold)).toMatchObject({
      ok: false,
      message: expect.stringContaining("does not fit")
    });
    const directFillReplacement = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [{ name: "region", type: "string" }],
      steps: [
        {
          id: "fill",
          kind: "fillMissingValues",
          params: {
            column: { id: "c:region", name: "region" },
            replacement: { $parameter: "region" }
          }
        }
      ]
    };
    expect(decodePortableRecipe(directFillReplacement)).toMatchObject({
      ok: false,
      message: expect.stringContaining("cannot place")
    });
    const typedFillValue: PortableRecipeFile = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [{ name: "region", type: "string" }],
      steps: [
        {
          id: "fill",
          kind: "fillMissingValues",
          params: {
            column: { id: "c:region", name: "region" },
            replacement: { kind: "string", value: { $parameter: "region" } }
          }
        }
      ]
    };
    expect(decodePortableRecipe(typedFillValue).ok).toBe(true);
    const binned: PortableRecipeFile = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [{ name: "bins", type: "integer" }],
      steps: [
        {
          id: "bin",
          kind: "binColumn",
          params: {
            column: { id: "c:amount", name: "amount" },
            method: "equalWidth",
            binCount: { $parameter: "bins" },
            newColumn: "amount_bin"
          }
        }
      ]
    };
    expect(decodePortableRecipe(binned).ok).toBe(true);
  });

  it("validates static step fields and references while placeholders are present", () => {
    const bogusMode = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [{ name: "count", type: "integer" }],
      steps: [
        {
          id: "slice",
          kind: "sliceRows",
          params: { mode: "bogus", count: { $parameter: "count" } }
        }
      ]
    };
    expect(decodePortableRecipe(bogusMode)).toMatchObject({
      ok: false,
      message: "The recipe cleaning plan is not valid for its source schema."
    });
    const thresholdsRecipe: PortableRecipeFile = {
      version: 1,
      backend: "polars",
      sourceSchema: schema,
      parameters: [
        { name: "low", type: "number" },
        { name: "high", type: "number" },
        { name: "pattern", type: "string" }
      ],
      steps: [
        {
          id: "bin",
          kind: "binColumn",
          params: {
            column: { id: "c:amount", name: "amount" },
            method: "custom",
            thresholds: [{ $parameter: "low" }, { $parameter: "high" }],
            newColumn: "amount_bin"
          }
        },
        {
          id: "regex",
          kind: "extractRegexGroup",
          params: {
            column: { id: "c:region", name: "region" },
            pattern: { $parameter: "pattern" },
            group: 1,
            newColumn: "prefix"
          }
        }
      ]
    };
    expect(decodePortableRecipe(thresholdsRecipe).ok).toBe(true);
    expect(bindPortableRecipe(thresholdsRecipe, { low: 5, high: 10, pattern: "(E)(M)" }).ok).toBe(true);
  });

  it("strictly rejects malformed recipe files, unknown fields, and bad placeholders", () => {
    expect(decodePortableRecipe({ ...portableRecipe, extra: true })).toMatchObject({ ok: false });
    expect(decodePortableRecipe({ ...portableRecipe, version: 2 })).toMatchObject({ ok: false });
    expect(decodePortableRecipe({ ...portableRecipe, rLibrary: "base" })).toMatchObject({ ok: false });
    expect(decodePortableRecipe({ ...portableRecipe, parameters: "none" })).toMatchObject({ ok: false });
    expect(decodePortableRecipeText('{"version":1,"version":1}')).toMatchObject({ ok: false });
    expect(decodePortableRecipeText("not json")).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        parameters: [
          { name: "min_date", type: "date" },
          { name: "min_date", type: "string" }
        ]
      })
    ).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        parameters: [{ name: "bad name", type: "string" }],
        steps: portableRecipe.steps
      })
    ).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        parameters: [{ name: "min_date", type: "date", default: "not-a-date" }]
      })
    ).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        parameters: [
          { name: "min_date", type: "date" },
          { name: "threshold", type: "number" },
          { name: "region", type: "string" },
          { name: "unused", type: "string" }
        ]
      })
    ).toMatchObject({ ok: false, message: expect.stringContaining("not referenced") });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        steps: [
          {
            id: "unknown-param",
            kind: "filterRows",
            params: {
              filterModel: {
                filters: [
                  {
                    column: { id: "c:date", name: "order_date" },
                    type: "date",
                    predicates: [{ kind: "predicate", operator: "gte", value: { $parameter: "missing" } }]
                  }
                ],
                sort: []
              }
            }
          }
        ]
      })
    ).toMatchObject({ ok: false, message: expect.stringContaining("unknown parameter") });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        steps: [
          {
            id: "bad-slot",
            kind: "sliceRows",
            params: { mode: "first", count: { $parameter: "region" } }
          }
        ],
        parameters: [{ name: "region", type: "string" }]
      })
    ).toMatchObject({ ok: false, message: expect.stringContaining("does not fit") });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        steps: [
          {
            id: "structural",
            kind: "selectColumns",
            params: { columns: [{ id: { $parameter: "region" }, name: "order_date" }] }
          }
        ]
      })
    ).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        steps: [{ id: "custom", kind: "customCode", params: { code: "df" } }, ...portableRecipe.steps],
        parameters: portableRecipe.parameters
      })
    ).toMatchObject({ ok: false });
    expect(
      decodePortableRecipe({
        ...portableRecipe,
        parameters: Array.from({ length: MAX_PORTABLE_RECIPE_PARAMETERS + 1 }, (_, index) => ({
          name: `p${index}`,
          type: "string"
        }))
      })
    ).toMatchObject({ ok: false });
  });

  it("validates parameter definitions and parses typed user inputs", () => {
    expect(decodeRecipeParameters([{ name: "flag", type: "boolean", default: false }])).toMatchObject({
      ok: true,
      parameters: [{ name: "flag", type: "boolean", default: false }]
    });
    expect(parseRecipeParameterInput("integer", " 42 ")).toEqual({ ok: true, value: 42 });
    expect(parseRecipeParameterInput("integer", "4.2")).toMatchObject({ ok: false });
    expect(parseRecipeParameterInput("number", "2.5")).toEqual({ ok: true, value: 2.5 });
    expect(parseRecipeParameterInput("number", "Infinity")).toMatchObject({ ok: false });
    expect(parseRecipeParameterInput("boolean", "TRUE")).toEqual({ ok: true, value: true });
    expect(parseRecipeParameterInput("date", "2024-02-29")).toEqual({ ok: true, value: "2024-02-29" });
    expect(parseRecipeParameterInput("date", "2023-02-29")).toMatchObject({ ok: false });
    expect(parseRecipeParameterInput("datetime", "2024-02-29T12:30:00Z")).toEqual({
      ok: true,
      value: "2024-02-29T12:30:00Z"
    });
    expect(parseRecipeParameterInput("datetime", "2024-02-29 12:30:00Z")).toMatchObject({ ok: false });
    expect(formatRecipeParameterValue("boolean", false)).toBe("false");
  });

  it("creates portable recipes from concrete validated plans and rejects invalid plans", () => {
    const concrete = bindPortableRecipe(portableRecipe, { region: "emea" });
    expect(concrete.ok).toBe(true);
    if (!concrete.ok) return;
    const created = createPortableRecipe(concrete.plan);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.recipe.parameters).toEqual([]);
    expect(created.recipe.steps).toEqual(concrete.plan.steps);
    expect(
      createPortableRecipe({
        backend: "polars",
        sourceSchema: schema,
        steps: [{ id: "custom", kind: "customCode", params: { code: "df" } }] as TransformStep[]
      })
    ).toMatchObject({ ok: false });
  });
});

function decodedPlan(recipe: PortableRecipeFile): unknown {
  return decodeRecipePlan({
    backend: recipe.backend,
    ...(recipe.backend === "r" ? { rLibrary: recipe.rLibrary ?? "base" } : {}),
    sourceSchema: recipe.sourceSchema,
    steps: recipe.steps
  });
}
