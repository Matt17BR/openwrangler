import { describe, expect, it } from "vitest";
import type { ColumnReference, ColumnSchema, ExpressionNode, OperationKind, TransformStep } from "../shared/protocol";
import { savedStepEditError } from "../webviews/operations/savedStepEditValidation";
import { remapStepColumnReferences } from "../shared/transformStepReferences";
import { isTransformStep } from "../shared/protocolValidation";

const text = { id: "c:text", name: "text" } as const;
const otherText = { id: "c:other-text", name: "other_text" } as const;
const value = { id: "c:value", name: "value" } as const;
const otherValue = { id: "c:other-value", name: "other_value" } as const;
const order = { id: "c:order", name: "order" } as const;
const date = { id: "c:date", name: "date" } as const;
const otherDate = { id: "c:other-date", name: "other_date" } as const;
const moment = { id: "c:moment", name: "moment" } as const;
const nested = { id: "c:nested", name: "nested" } as const;
const mystery = { id: "c:mystery", name: "mystery" } as const;
const missing = { id: "c:missing", name: "missing" } as const;
const record = { id: "c:record", name: "record" } as const;

const schema = [
  column(text, 0, "string", "String"),
  column(otherText, 1, "string", "String"),
  column(value, 2, "float", "Float64"),
  column(otherValue, 3, "float", "Float64"),
  column(order, 4, "integer", "Int64"),
  column(date, 5, "date", "Date"),
  column(nested, 6, "list", "List(String)"),
  column(mystery, 7, "unknown", "Null"),
  column(record, 8, "struct", "Struct"),
  column(otherDate, 9, "date", "Date"),
  column(moment, 10, "datetime", "Datetime")
] satisfies ColumnSchema[];

function column(
  reference: ColumnReference,
  position: number,
  type: ColumnSchema["type"],
  rawType: string
): ColumnSchema {
  return { ...reference, position, type, rawType, nullable: true };
}

type StepByKind = { [Kind in OperationKind]: Extract<TransformStep, { kind: Kind }> };

const validSteps = {
  explodeList: step("explodeList", { column: nested }),
  sortRows: step("sortRows", { rules: [{ column: text, direction: "asc", nulls: "last" }] }),
  filterRows: step("filterRows", {
    filterModel: {
      filters: [{ column: text, type: "string", predicates: [] }],
      sort: [{ column: value, direction: "desc", nulls: "first" }]
    }
  }),
  dropMissingRows: step("dropMissingRows", { columns: [text], how: "any" }),
  fillMissingValues: step("fillMissingValues", { column: value, replacement: { kind: "median" } }),
  dropDuplicates: step("dropDuplicates", { columns: [text], keep: "first" }),
  markDuplicates: step("markDuplicates", { columns: [text, nested, mystery], newColumn: "is_duplicate" }),
  selectColumns: step("selectColumns", { columns: [text] }),
  dropColumns: step("dropColumns", { columns: [text] }),
  renameColumn: step("renameColumn", { column: text, newName: "renamed" }),
  cloneColumn: step("cloneColumn", { column: text, newName: "copy" }),
  extractStructFields: step("extractStructFields", {
    column: record,
    fields: [{ field: " city ", newColumn: " address.city " }]
  }),
  castColumn: step("castColumn", { column: text, dtype: "string" }),
  formula: step("formula", {
    leftColumn: value,
    rightColumn: otherValue,
    operator: "add",
    newColumn: "total"
  }),
  expression: step("expression", {
    newColumn: "label",
    resultType: "string",
    expression: {
      kind: "case",
      branches: [
        {
          when: {
            kind: "condition",
            column: value,
            columnType: "float",
            predicate: { kind: "predicate", operator: "gte", value: 10 }
          },
          then: {
            kind: "call",
            function: "upper",
            arguments: [{ kind: "column", column: text, columnType: "string" }]
          }
        }
      ],
      otherwise: { kind: "literal", value: "n/a" }
    }
  }),
  conditionalColumn: step("conditionalColumn", {
    column: value,
    columnType: "float",
    predicate: { kind: "predicate", operator: "gte", value: "10" },
    newColumn: "label",
    resultType: "string",
    trueValue: "high",
    falseValue: "",
    missingValue: null
  }),
  textLength: step("textLength", { column: text, newColumn: "length" }),
  oneHotEncode: step("oneHotEncode", { columns: [text] }),
  multiLabelBinarize: step("multiLabelBinarize", { column: text, delimiter: "," }),
  findReplace: step("findReplace", { column: text, find: "a", replacement: "b" }),
  replaceMatches: step("replaceMatches", {
    columns: [text],
    find: "a",
    replacement: "b",
    matchCase: false,
    wholeCell: false,
    spelling: "portable"
  }),
  stripText: step("stripText", { column: text }),
  splitText: step("splitText", { column: text, delimiter: ",", index: 0, newColumn: "part" }),
  splitTextColumns: step("splitTextColumns", {
    column: text,
    delimiter: ",",
    newColumns: ["first", "second"]
  }),
  pivotLonger: step("pivotLonger", {
    columns: [text, otherText],
    labelColumn: "variable",
    valueColumn: "reading"
  }),
  pivotWider: step("pivotWider", {
    namesFrom: text,
    valuesFrom: value,
    outputs: [
      {
        key: {
          kind: "typedSelection",
          version: 1,
          columnType: "string",
          cell: { kind: "string", raw: "a", display: "a", isNull: false, isNaN: false }
        },
        name: "a_value"
      },
      {
        key: {
          kind: "typedSelection",
          version: 1,
          columnType: "string",
          cell: { kind: "string", raw: "b", display: "b", isNull: false, isNaN: false }
        },
        name: "b_value"
      }
    ]
  }),
  extractRegexGroup: step("extractRegexGroup", {
    column: text,
    pattern: "([A-Za-z]+)",
    group: 1,
    newColumn: "word"
  }),
  capitalizeText: step("capitalizeText", { column: text }),
  lowerText: step("lowerText", { column: text }),
  upperText: step("upperText", { column: text }),
  denseRank: step("denseRank", { column: value, direction: "desc", newColumn: "rank" }),
  minMaxScale: step("minMaxScale", { column: value }),
  roundNumber: step("roundNumber", { column: value, decimals: 2 }),
  binColumn: step("binColumn", {
    column: value,
    method: "equalWidth",
    binCount: 4,
    newColumn: "value_bin"
  }),
  floorNumber: step("floorNumber", { column: value }),
  ceilNumber: step("ceilNumber", { column: value }),
  formatDatetime: step("formatDatetime", { column: date, format: "%Y-%m-%d" }),
  extractDatetimePart: step("extractDatetimePart", { column: date, part: "month", newColumn: "month" }),
  truncateDatetime: step("truncateDatetime", { column: date, part: "month", newColumn: "month_start" }),
  dateDiff: step("dateDiff", {
    startColumn: date,
    endColumn: otherDate,
    unit: "day",
    newColumn: "gap"
  }),
  dateAdd: step("dateAdd", { column: date, amount: 1, unit: "month", newColumn: "shifted" }),
  convertTimezone: step("convertTimezone", { column: moment, timezone: "Asia/Tokyo", newColumn: "tokyo" }),
  windowFunction: step("windowFunction", {
    function: "rolling_mean",
    partitionBy: [text],
    orderBy: [{ column: order, direction: "asc", nulls: "last" }],
    column: value,
    window: 3,
    newColumn: "rolling"
  }),
  groupBy: step("groupBy", {
    keys: [text],
    aggregations: [{ column: value, operation: "sum", alias: "total" }]
  }),
  lookupColumns: step("lookupColumns", {
    file: { path: "/data/lookup.parquet", format: "parquet" },
    keys: [
      { column: text, lookupColumn: "text" },
      { column: date, lookupColumn: "day" }
    ],
    columns: [{ lookupColumn: "region", newColumn: "region" }]
  }),
  byExample: step("byExample", {
    sourceColumns: [text],
    newColumn: "example",
    examples: [
      { inputs: ["a"], output: "A" },
      { inputs: ["b"], output: "B" }
    ],
    program: { kind: "case", style: "upper", input: { kind: "column", column: text } }
  }),
  sliceRows: step("sliceRows", {
    mode: "random",
    percentage: 50,
    seed: 7,
    stratifyColumn: date
  }),
  combineColumns: step("combineColumns", {
    columns: [text, otherText],
    delimiter: " | ",
    nullHandling: "skipNulls",
    newColumn: "combined"
  }),
  appendFile: step("appendFile", { file: { path: "/data/extra.parquet", format: "parquet" } }),
  joinTables: step("joinTables", {
    joinType: "left",
    file: { path: "/data/other.parquet", format: "parquet" },
    keys: [
      { column: text, rightColumn: "text" },
      { column: date, rightColumn: "day" }
    ],
    columns: [{ rightColumn: "region", newColumn: "region_name" }]
  }),
  customCode: step("customCode", { code: "result = df" }),
  sqlQuery: step("sqlQuery", { query: "SELECT * FROM df" })
} satisfies StepByKind;

function step<Kind extends OperationKind>(
  kind: Kind,
  params: Extract<TransformStep, { kind: Kind }>["params"]
): Extract<TransformStep, { kind: Kind }> {
  return { id: `step-${kind}`, kind, params } as Extract<TransformStep, { kind: Kind }>;
}

describe("savedStepEditError", () => {
  it("requires the recorded Struct parent without inferring children from raw type text", () => {
    const saved = validSteps.extractStructFields;
    const changed = schema.map((column) =>
      column.id === record.id ? { ...column, type: "unknown" as const } : column
    );
    expect(savedStepEditError(saved, changed)).toContain("field extraction requires a Struct column");
    expect(savedStepEditError(saved, schema)).toBeUndefined();
  });
  it("requires text, integer, Boolean or date lookup keys in the recorded schema", () => {
    const saved = validSteps.lookupColumns;
    expect(savedStepEditError(saved, schema)).toBeUndefined();
    const changed = schema.map((column) =>
      column.id === date.id ? { ...column, type: "datetime" as const, rawType: "Datetime" } : column
    );
    const error = savedStepEditError(saved, changed);
    expect(error).toContain("saved lookup key 2 uses a recorded datetime column");
    expect(error).toContain("lookup keys must be text, integer, Boolean or date columns");
  });
  it("requires the recorded Text input for a saved date layout", () => {
    const saved = step("castColumn", { column: text, dtype: "datetime", inputFormat: "DD/MM/YYYY" });
    expect(savedStepEditError(saved, schema)).toBeUndefined();
    const changed = schema.map((column) =>
      column.id === text.id ? { ...column, type: "datetime" as const, rawType: "Datetime" } : column
    );
    expect(savedStepEditError(saved, changed)).toContain("an input date format requires a Text column");
    expect(savedStepEditError(step("castColumn", { column: text, dtype: "datetime" }), changed)).toBeUndefined();
  });

  it("requires the saved List identity and type before editing expansion", () => {
    const saved = validSteps.explodeList;
    expect(savedStepEditError(saved, schema)).toBeUndefined();
    expect(
      savedStepEditError(
        saved,
        schema.filter((column) => column.id !== nested.id)
      )
    ).toContain("c:nested");
    expect(
      savedStepEditError(
        saved,
        schema.map((column) =>
          column.id === nested.id ? { ...column, type: "string" as const, rawType: "String" } : column
        )
      )
    ).toContain("list expansion requires a List column");
    expect(savedStepEditError({ ...saved, params: { column: { ...nested, name: "other" } } }, schema)).toContain(
      "expects column name"
    );
  });

  it.each(Object.values(validSteps))("accepts a valid saved $kind operation", (savedStep) => {
    expect(savedStepEditError(savedStep, schema)).toBeUndefined();
    const original = structuredClone(savedStep);
    const ids = new Map(schema.map((item, index) => [item.id, schema[(index + 1) % schema.length].id]));
    const mapped = remapStepColumnReferences(
      savedStep,
      new Map(schema.map((item) => [item.id, { id: ids.get(item.id)!, name: item.name }]))
    );
    expect(typeof mapped).not.toBe("string");
    if (typeof mapped === "string") throw new Error(mapped);
    expect(
      savedStepEditError(
        mapped,
        schema.map((item) => ({ ...item, id: ids.get(item.id)! }))
      )
    ).toBeUndefined();
    expect(savedStep).toEqual(original);
  });

  it("validates saved datetime toolbox column types and distinct date-difference references", () => {
    expect(
      savedStepEditError(
        validSteps.extractDatetimePart,
        schema.map((item) => (item.id === date.id ? { ...item, type: "string" as const, rawType: "String" } : item))
      )
    ).toContain("date or datetime column");
    expect(
      savedStepEditError(
        validSteps.convertTimezone,
        schema.map((item) => (item.id === moment.id ? { ...item, type: "date" as const, rawType: "Date" } : item))
      )
    ).toContain("datetime column");
    expect(
      savedStepEditError(
        {
          ...validSteps.dateDiff,
          params: { ...validSteps.dateDiff.params, endColumn: date }
        },
        schema
      )
    ).toContain("repeats column ID");
    expect(
      savedStepEditError(
        {
          ...validSteps.dateDiff,
          params: {
            ...validSteps.dateDiff.params,
            endColumn: { id: missing.id, name: missing.name }
          }
        },
        schema
      )
    ).toContain("c:missing");
  });

  it("validates saved expression column identities, types, and output collisions", () => {
    const saved = validSteps.expression;
    expect(savedStepEditError(saved, schema)).toBeUndefined();
    for (const changed of [
      { ...schema[0], name: "renamed" },
      { ...schema[0], type: "integer" as const },
      { ...schema[2], id: "replacement" }
    ]) {
      const targetId = changed.id === "replacement" ? value.id : changed.id;
      expect(
        savedStepEditError(
          saved,
          schema.map((column) => (column.id === targetId ? changed : column))
        )
      ).toBeDefined();
    }
    expect(
      savedStepEditError(
        { ...saved, params: { ...saved.params, newColumn: "__open_wrangler_internal_row_id_x" } },
        schema
      )
    ).toContain("internal row-identity prefix");
    expect(
      savedStepEditError(
        {
          ...saved,
          params: {
            ...saved.params,
            expression: { kind: "literal", value: 1 }
          }
        },
        schema
      )
    ).toContain("resultType");
    expect(savedStepEditError({ ...saved, params: { ...saved.params, newColumn: "a\r\nb" } }, schema)).toContain(
      "line breaks"
    );
    const caseExpression = saved.params.expression as Extract<ExpressionNode, { kind: "case" }>;
    expect(
      savedStepEditError(
        {
          ...saved,
          params: {
            ...saved.params,
            expression: {
              ...caseExpression,
              otherwise: { kind: "literal", value: "a\nb" }
            }
          }
        },
        schema
      )
    ).toContain("line breaks");
  });

  it("requires exact conditional input identity/type and lossless form operands", () => {
    const saved = validSteps.conditionalColumn;
    for (const changed of [
      { ...schema[2], id: "replacement" },
      { ...schema[2], name: "renamed" },
      { ...schema[2], type: "integer" as const }
    ]) {
      expect(
        savedStepEditError(
          saved,
          schema.map((column) => (column.id === value.id ? changed : column))
        )
      ).toBeDefined();
    }
    const token = {
      kind: "typedSelection",
      version: 1,
      columnType: "float",
      cell: { kind: "float", raw: 10, display: "10", isNull: false, isNaN: false }
    };
    expect(
      savedStepEditError(
        { ...saved, params: { ...saved.params, predicate: { kind: "predicate", operator: "gte", value: token } } },
        schema
      )
    ).toContain("cannot preserve");
  });

  it("refuses conditional text that single-line fields would change", () => {
    const saved = validSteps.conditionalColumn;
    for (const key of ["trueValue", "falseValue", "missingValue", "newColumn"] as const) {
      expect(savedStepEditError({ ...saved, params: { ...saved.params, [key]: "a\r\nb" } }, schema)).toContain(
        "cannot preserve"
      );
    }
    for (const key of ["value", "secondValue"] as const) {
      const predicate = {
        kind: "predicate" as const,
        operator: "between" as const,
        value: "1",
        secondValue: "2",
        [key]: "1\n2"
      };
      expect(savedStepEditError({ ...saved, params: { ...saved.params, predicate } }, schema)).toContain(
        "cannot preserve"
      );
    }
  });

  it("requires saved slice stratification and combine inputs to keep compatible recorded types", () => {
    const slice = validSteps.sliceRows;
    expect(savedStepEditError(slice, schema)).toBeUndefined();
    const nonOrderable = schema.map((column) =>
      column.id === date.id ? { ...column, type: "list" as const, rawType: "List(Date)" } : column
    );
    expect(savedStepEditError(slice, nonOrderable)).toContain("orderable scalar column");
    const unknownOrderable = schema.map((column) =>
      column.id === date.id ? { ...column, type: "unknown" as const, rawType: "Null" } : column
    );
    expect(savedStepEditError(slice, unknownOrderable)).toContain("orderable scalar column");
    expect(savedStepEditError(step("sliceRows", { mode: "last", count: 2 }), schema)).toBeUndefined();

    const combine = validSteps.combineColumns;
    expect(savedStepEditError(combine, schema)).toBeUndefined();
    for (const target of [text.id, otherText.id]) {
      const nonText = schema.map((column) =>
        column.id === target ? { ...column, type: "integer" as const, rawType: "Int64" } : column
      );
      expect(savedStepEditError(combine, nonText)).toContain("combining columns requires text columns");
    }
  });

  it("accepts saved append steps with file or live variable sources", () => {
    expect(savedStepEditError(validSteps.appendFile, schema)).toBeUndefined();
    expect(savedStepEditError(step("appendFile", { variable: "other_df" }), schema)).toBeUndefined();
  });

  it("validates saved join steps, key types, output names, and live variable sources", () => {
    const saved = validSteps.joinTables;
    expect(savedStepEditError(saved, schema)).toBeUndefined();
    expect(
      savedStepEditError(
        step("joinTables", {
          joinType: "inner",
          variable: "other_df",
          keys: [{ column: text, rightColumn: "k" }],
          columns: []
        }),
        schema
      )
    ).toBeUndefined();
    const changed = schema.map((column) =>
      column.id === date.id ? { ...column, type: "datetime" as const, rawType: "Datetime" } : column
    );
    expect(savedStepEditError(saved, changed)).toContain("join key 2 uses a recorded datetime column");
    expect(
      savedStepEditError(
        { ...saved, params: { ...saved.params, columns: [{ rightColumn: "a", newColumn: "TEXT" }] } },
        schema
      )
    ).toContain("colliding output names");
    expect(
      savedStepEditError(
        { ...saved, params: { ...saved.params, columns: [{ rightColumn: "a", newColumn: "line\nbreak" }] } },
        schema
      )
    ).toContain("not portable");
  });

  it("requires the recorded schema and rejects duplicate schema identities", () => {
    expect(savedStepEditError(validSteps.renameColumn, undefined)).toContain("recorded input schema is unavailable");
    expect(savedStepEditError(validSteps.renameColumn, [schema[0], { ...schema[1], id: schema[0].id }])).toContain(
      "recorded input schema contains duplicate column IDs"
    );
  });

  it.each([
    ["sort rules", step("sortRows", { rules: [{ column: missing, direction: "asc", nulls: "last" }] }), "sort rule 1"],
    [
      "filters",
      step("filterRows", {
        filterModel: { filters: [{ column: missing, type: "string", predicates: [] }], sort: [] }
      }),
      "filter 1"
    ],
    [
      "filter-step sorts",
      step("filterRows", {
        filterModel: {
          filters: [],
          sort: [{ column: missing, direction: "asc", nulls: "last" }]
        }
      }),
      "filter-step sort 1"
    ],
    ["optional column lists", step("dropMissingRows", { columns: [missing] }), "column 1"],
    ["drop-duplicates lists", step("dropDuplicates", { columns: [missing] }), "column 1"],
    ["mark-duplicates lists", step("markDuplicates", { columns: [missing], newColumn: "flag" }), "column 1"],
    ["select lists", step("selectColumns", { columns: [missing] }), "column 1"],
    ["drop lists", step("dropColumns", { columns: [missing] }), "column 1"],
    ["encoding lists", step("oneHotEncode", { columns: [missing] }), "column 1"],
    [
      "formula operands",
      step("formula", { leftColumn: value, rightColumn: missing, operator: "add", newColumn: "total" }),
      "right formula column"
    ],
    [
      "formula chained operands",
      step("formula", {
        leftColumn: value,
        newColumn: "total",
        terms: [{ operator: "add", rightColumn: missing }]
      }),
      "formula term 1 right column"
    ],
    ["fill targets", step("fillMissingValues", { column: missing, replacement: { kind: "median" } }), "fill target"],
    [
      "fill fallbacks",
      step("fillMissingValues", {
        column: text,
        replacement: { kind: "fallbackColumns", columns: [missing] }
      }),
      "fallback column 1"
    ],
    [
      "fill group keys",
      step("fillMissingValues", {
        column: value,
        replacement: { kind: "groupedStatistic", statistic: "median", keys: [missing] }
      }),
      "group key 1"
    ],
    [
      "fill calculation order",
      step("fillMissingValues", {
        column: text,
        replacement: {
          kind: "directional",
          direction: "forward",
          orderBy: [{ column: missing, direction: "asc", nulls: "last" }]
        }
      }),
      "calculation order 1"
    ],
    [
      "fill interpolation coordinate",
      step("fillMissingValues", {
        column: value,
        replacement: { kind: "linearInterpolation", coordinate: missing }
      }),
      "interpolation coordinate"
    ],
    ["single input columns", step("renameColumn", { column: missing, newName: "renamed" }), "input column"],
    ["rank input", step("denseRank", { column: missing, direction: "asc", newColumn: "rank" }), "input column"],
    [
      "window partition columns",
      step("windowFunction", {
        function: "row_number",
        partitionBy: [missing],
        orderBy: [],
        newColumn: "rn"
      }),
      "window partition 1"
    ],
    [
      "window order columns",
      step("windowFunction", {
        function: "row_number",
        partitionBy: [],
        orderBy: [{ column: missing, direction: "asc", nulls: "last" }],
        newColumn: "rn"
      }),
      "window order 1"
    ],
    [
      "window value column",
      step("windowFunction", {
        function: "cumsum",
        partitionBy: [],
        orderBy: [],
        column: missing,
        newColumn: "total"
      }),
      "window value column"
    ],
    [
      "group keys",
      step("groupBy", {
        keys: [missing],
        aggregations: [{ column: value, operation: "sum", alias: "total" }]
      }),
      "group key 1"
    ],
    [
      "aggregation values",
      step("groupBy", {
        keys: [text],
        aggregations: [{ column: missing, operation: "sum", alias: "total" }]
      }),
      "aggregation value 1"
    ],
    [
      "by-example sources",
      step("byExample", {
        sourceColumns: [missing],
        newColumn: "example",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ],
        program: { kind: "literal", value: "A" }
      }),
      "by-example source 1"
    ],
    [
      "by-example program operands",
      step("byExample", {
        sourceColumns: [text],
        newColumn: "example",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ],
        program: { kind: "column", column: missing }
      }),
      "by-example program operand 1"
    ]
  ] satisfies [caseName: string, savedStep: TransformStep, message: string][])(
    "checks missing references in %s",
    (_caseName, savedStep, message) => {
      expect(savedStepEditError(savedStep, schema)).toContain(`saved ${message} refers to column ID “c:missing”`);
      const mapped = remapStepColumnReferences(
        savedStep,
        new Map([["c:missing", { id: "c:remapped-missing", name: "missing" }]])
      );
      if (typeof mapped === "string") throw new Error(mapped);
      expect(savedStepEditError(mapped, schema)).toContain(`saved ${message} refers to column ID “c:remapped-missing”`);
    }
  );

  it("rejects saved window function type mismatches and outputs", () => {
    expect(
      savedStepEditError(
        step("windowFunction", {
          function: "cumsum",
          partitionBy: [text],
          orderBy: [{ column: order, direction: "asc", nulls: "last" }],
          column: text,
          newColumn: "total"
        }),
        schema
      )
    ).toContain("this window function requires a numeric column");
    expect(
      savedStepEditError(
        step("windowFunction", {
          function: "row_number",
          partitionBy: [nested],
          orderBy: [],
          newColumn: "rn"
        }),
        schema
      )
    ).toContain("window partition columns must be orderable scalar columns");
  });

  it("rejects saved-reference name and filter-type mismatches", () => {
    expect(
      savedStepEditError(step("renameColumn", { column: { ...text, name: "old_name" }, newName: "renamed" }), schema)
    ).toContain("expects column name “old_name”");
    expect(
      savedStepEditError(
        step("filterRows", {
          filterModel: { filters: [{ column: value, type: "string", predicates: [] }], sort: [] }
        }),
        schema
      )
    ).toContain("declares type “string”, but its recorded input column has type “float”");
  });

  it.each([
    [
      "sort rules",
      step("sortRows", {
        rules: [
          { column: text, direction: "asc", nulls: "last" },
          { column: text, direction: "desc", nulls: "first" }
        ]
      })
    ],
    [
      "filters",
      step("filterRows", {
        filterModel: {
          filters: [
            { column: text, type: "string", predicates: [] },
            { column: text, type: "string", predicates: [] }
          ],
          sort: []
        }
      })
    ],
    [
      "filter-step sorts",
      step("filterRows", {
        filterModel: {
          filters: [],
          sort: [
            { column: value, direction: "asc", nulls: "last" },
            { column: value, direction: "desc", nulls: "first" }
          ]
        }
      })
    ],
    ["column list", step("oneHotEncode", { columns: [text, text] })],
    ["column list", step("markDuplicates", { columns: [text, text], newColumn: "flag" })],
    [
      "fill columns",
      step("fillMissingValues", {
        column: text,
        replacement: { kind: "fallbackColumns", columns: [text] }
      })
    ],
    [
      "window partition columns",
      step("windowFunction", {
        function: "row_number",
        partitionBy: [text, text],
        orderBy: [],
        newColumn: "rn"
      })
    ],
    [
      "window order columns",
      step("windowFunction", {
        function: "row_number",
        partitionBy: [],
        orderBy: [
          { column: value, direction: "asc", nulls: "last" },
          { column: value, direction: "desc", nulls: "first" }
        ],
        newColumn: "rn"
      })
    ],
    [
      "group keys",
      step("groupBy", {
        keys: [text, text],
        aggregations: [{ column: value, operation: "sum", alias: "total" }]
      })
    ],
    [
      "by-example sources",
      step("byExample", {
        sourceColumns: [text, text],
        newColumn: "example",
        examples: [
          { inputs: ["a", "a"], output: "A" },
          { inputs: ["b", "b"], output: "B" }
        ],
        program: { kind: "column", column: text }
      })
    ]
  ] satisfies [group: string, savedStep: TransformStep][])(
    "rejects duplicate identities within %s",
    (group, savedStep) => {
      expect(savedStepEditError(savedStep, schema)).toContain(`saved ${group} repeats column ID`);
    }
  );

  it("permits repeated formula operands and aggregation inputs where repetition is meaningful", () => {
    const repeated = step("formula", { leftColumn: value, rightColumn: value, operator: "add", newColumn: "doubled" });
    expect(
      remapStepColumnReferences(
        repeated,
        new Map([
          [value.id, { id: otherValue.id, name: value.name }],
          [otherValue.id, { id: value.id, name: otherValue.name }]
        ])
      )
    ).toEqual({
      ...repeated,
      params: {
        ...repeated.params,
        leftColumn: { ...value, id: otherValue.id },
        rightColumn: { ...value, id: otherValue.id }
      }
    });
    expect(repeated.params.leftColumn).toEqual(value);
    expect(
      savedStepEditError(
        step("formula", { leftColumn: value, rightColumn: value, operator: "add", newColumn: "doubled" }),
        schema
      )
    ).toBeUndefined();
    expect(
      savedStepEditError(
        step("groupBy", {
          keys: [text],
          aggregations: [
            { column: value, operation: "sum", alias: "total" },
            { column: value, operation: "mean", alias: "average" }
          ]
        }),
        schema
      )
    ).toBeUndefined();
    const chain = step("formula", {
      leftColumn: value,
      newColumn: "combined",
      terms: [
        { operator: "add", rightColumn: value },
        { operator: "multiply", value: 2 },
        { operator: "subtract", rightColumn: otherValue }
      ]
    });
    expect(savedStepEditError(chain, schema)).toBeUndefined();
    expect(
      remapStepColumnReferences(
        chain,
        new Map([
          [value.id, { id: otherValue.id, name: value.name }],
          [otherValue.id, { id: value.id, name: otherValue.name }]
        ])
      )
    ).toEqual({
      ...chain,
      params: {
        ...chain.params,
        leftColumn: { ...value, id: otherValue.id },
        terms: [
          { operator: "add", rightColumn: { ...value, id: otherValue.id } },
          { operator: "multiply", value: 2 },
          { operator: "subtract", rightColumn: { ...otherValue, id: value.id } }
        ]
      }
    });
  });

  it.each([
    [
      "formula left operand",
      step("formula", { leftColumn: text, rightColumn: otherValue, operator: "add", newColumn: "total" }),
      "left formula column",
      "formula inputs must be numeric"
    ],
    [
      "formula right operand",
      step("formula", { leftColumn: value, rightColumn: text, operator: "add", newColumn: "total" }),
      "right formula column",
      "formula inputs must be numeric"
    ],
    [
      "formula chained operand",
      step("formula", {
        leftColumn: value,
        newColumn: "total",
        terms: [
          { operator: "add", value: 1 },
          { operator: "subtract", rightColumn: text }
        ]
      }),
      "formula term 2 right column",
      "formula inputs must be numeric"
    ],
    ["text length", step("textLength", { column: value, newColumn: "length" }), "input column", "string column"],
    [
      "multi-label encoding",
      step("multiLabelBinarize", { column: value, delimiter: "," }),
      "input column",
      "string column"
    ],
    [
      "find and replace",
      step("findReplace", { column: value, find: "a", replacement: "b" }),
      "input column",
      "string column"
    ],
    ["strip text", step("stripText", { column: value }), "input column", "string column"],
    [
      "split text",
      step("splitText", { column: value, delimiter: ",", index: 0, newColumn: "part" }),
      "input column",
      "string column"
    ],
    ["capitalize text", step("capitalizeText", { column: value }), "input column", "string column"],
    ["lower text", step("lowerText", { column: value }), "input column", "string column"],
    ["upper text", step("upperText", { column: value }), "input column", "string column"],
    ["min-max scale", step("minMaxScale", { column: text }), "input column", "numeric operation"],
    ["round number", step("roundNumber", { column: text, decimals: 2 }), "input column", "numeric operation"],
    ["floor number", step("floorNumber", { column: text }), "input column", "numeric operation"],
    ["ceil number", step("ceilNumber", { column: text }), "input column", "numeric operation"],
    [
      "format datetime",
      step("formatDatetime", { column: text, format: "%Y-%m-%d" }),
      "input column",
      "date or datetime"
    ],
    ["one-hot encoding", step("oneHotEncode", { columns: [nested] }), "column 1", "portable scalar"],
    [
      "group key",
      step("groupBy", {
        keys: [nested],
        aggregations: [{ column: value, operation: "sum", alias: "total" }]
      }),
      "group key 1",
      "portable scalar"
    ],
    [
      "by-example source",
      step("byExample", {
        sourceColumns: [nested],
        newColumn: "example",
        examples: [
          { inputs: ["a"], output: "A" },
          { inputs: ["b"], output: "B" }
        ],
        program: { kind: "column", column: nested }
      }),
      "by-example source 1",
      "portable scalar"
    ]
  ] satisfies [caseName: string, savedStep: TransformStep, reference: string, requirement: string][])(
    "rejects operation/type mismatch: %s",
    (_caseName, savedStep, reference, requirement) => {
      const error = savedStepEditError(savedStep, schema);
      expect(error).toContain(`saved ${reference} uses a recorded`);
      expect(error).toContain(requirement);
    }
  );

  it.each([
    ["sum", text],
    ["mean", text],
    ["median", text],
    ["min", nested],
    ["max", nested],
    ["count", nested],
    ["nUnique", nested],
    ["first", nested],
    ["last", nested]
  ] as const)("rejects a %s aggregation whose saved input type is incompatible", (operation, reference) => {
    const error = savedStepEditError(
      step("groupBy", {
        keys: [text],
        aggregations: [{ column: reference, operation, alias: "result" }]
      }),
      schema
    );
    expect(error).toContain("saved aggregation value 1 uses a recorded");
    expect(error).toContain(`the ${operation} aggregation does not support that column type`);
  });

  it.each([
    [
      "fallback type mismatch",
      step("fillMissingValues", {
        column: text,
        replacement: { kind: "fallbackColumns", columns: [value] }
      }),
      "not compatible with the recorded string target"
    ],
    [
      "unorderable directional key",
      step("fillMissingValues", {
        column: text,
        replacement: {
          kind: "directional",
          direction: "forward",
          orderBy: [{ column: nested, direction: "asc", nulls: "last" }]
        }
      }),
      "cannot be ordered safely"
    ],
    [
      "non-float interpolation target",
      step("fillMissingValues", {
        column: order,
        replacement: { kind: "linearInterpolation", coordinate: date }
      }),
      "interpolation target is not a floating-point column"
    ],
    [
      "unsafe interpolation coordinate",
      step("fillMissingValues", {
        column: value,
        replacement: { kind: "linearInterpolation", coordinate: text }
      }),
      "interpolation coordinate cannot be used safely"
    ],
    [
      "unusable grouped key",
      step("fillMissingValues", {
        column: value,
        replacement: { kind: "groupedStatistic", statistic: "mean", keys: [nested] }
      }),
      "cannot be used for grouped filling"
    ]
  ] satisfies [caseName: string, savedStep: TransformStep, message: string][])(
    "rejects fill compatibility: %s",
    (_caseName, savedStep, message) => {
      expect(savedStepEditError(savedStep, schema)).toContain(message);
    }
  );

  it.each([
    step("fillMissingValues", {
      column: text,
      replacement: { kind: "fallbackColumns", columns: [otherText] }
    }),
    step("fillMissingValues", {
      column: text,
      replacement: {
        kind: "directional",
        direction: "backward",
        orderBy: [{ column: order, direction: "asc", nulls: "last" }]
      }
    }),
    step("fillMissingValues", {
      column: value,
      replacement: { kind: "linearInterpolation", coordinate: date }
    }),
    step("fillMissingValues", {
      column: value,
      replacement: { kind: "groupedStatistic", statistic: "mean", keys: [text] }
    })
  ])("accepts compatible saved fill references for $params.replacement.kind", (savedStep) => {
    expect(savedStepEditError(savedStep, schema)).toBeUndefined();
  });

  it.each([
    [
      "unsupported target",
      step("fillMissingValues", { column: nested, replacement: { kind: "string", value: "" } }),
      "does not support filling"
    ],
    ["median target", step("fillMissingValues", { column: text, replacement: { kind: "median" } }), "not compatible"],
    ["mean target", step("fillMissingValues", { column: order, replacement: { kind: "mean" } }), "not compatible"],
    [
      "most-frequent target",
      step("fillMissingValues", { column: value, replacement: { kind: "mostFrequent" } }),
      "not compatible"
    ],
    [
      "grouped-median target",
      step("fillMissingValues", {
        column: text,
        replacement: { kind: "groupedStatistic", statistic: "median", keys: [order] }
      }),
      "not compatible"
    ],
    [
      "grouped-mean target",
      step("fillMissingValues", {
        column: order,
        replacement: { kind: "groupedStatistic", statistic: "mean", keys: [text] }
      }),
      "not compatible"
    ],
    [
      "grouped-most-frequent target",
      step("fillMissingValues", {
        column: value,
        replacement: { kind: "groupedStatistic", statistic: "mostFrequent", keys: [text] }
      }),
      "not compatible"
    ],
    [
      "directional target",
      step("fillMissingValues", {
        column: mystery,
        replacement: {
          kind: "directional",
          direction: "forward",
          orderBy: [{ column: order, direction: "asc", nulls: "last" }]
        }
      }),
      "not compatible"
    ],
    [
      "explicit value kind",
      step("fillMissingValues", { column: order, replacement: { kind: "float", value: "1" } }),
      "not compatible"
    ]
  ] satisfies [caseName: string, savedStep: TransformStep, message: string][])(
    "rejects saved fill method/target policy mismatch: %s",
    (_caseName, savedStep, message) => {
      expect(savedStepEditError(savedStep, schema)).toContain(message);
    }
  );

  it("requires a deterministic by-example program and contains every nested operand within selected sources", () => {
    expect(
      savedStepEditError(
        step("byExample", {
          sourceColumns: [text],
          newColumn: "example",
          examples: [
            { inputs: ["a"], output: "A" },
            { inputs: ["b"], output: "B" }
          ]
        }),
        schema
      )
    ).toContain("has no deterministic program");

    const nestedProgramStep = step("byExample", {
      sourceColumns: [text],
      newColumn: "example",
      examples: [
        { inputs: ["a"], output: "A" },
        { inputs: ["b"], output: "B" }
      ],
      program: {
        kind: "concat",
        parts: [
          { kind: "slice", input: { kind: "column", column: text }, start: 0 },
          {
            kind: "arithmetic",
            left: { kind: "literal", value: 1 },
            operator: "add",
            right: { kind: "column", column: otherValue }
          }
        ]
      }
    });
    expect(savedStepEditError(nestedProgramStep, schema)).toContain(
      "column ID “c:other-value” outside its selected sources"
    );
    expect(
      savedStepEditError(
        { ...nestedProgramStep, params: { ...nestedProgramStep.params, sourceColumns: [text, otherValue] } },
        schema
      )
    ).toBeUndefined();
  });

  it("rejects saved regex extraction whose output name cannot hydrate in a single-line control", () => {
    expect(
      savedStepEditError(
        step("extractRegexGroup", {
          column: text,
          pattern: "([A-Za-z]+)",
          group: 1,
          newColumn: "first\nsecond"
        }),
        schema
      )
    ).toContain("single-line Unicode scalar text");
  });

  it("handles custom code explicitly and fails closed for an unknown operation kind", () => {
    expect(savedStepEditError(validSteps.customCode, schema)).toBeUndefined();
    const unknownStep = { id: "future", kind: "futureOperation", params: {} } as unknown as TransformStep;
    expect(savedStepEditError(unknownStep, schema)).toContain("operation kind “futureOperation” is unsupported");
    expect(remapStepColumnReferences(unknownStep, new Map())).toContain(
      "operation kind “futureOperation” is unsupported"
    );
    expect(
      remapStepColumnReferences(
        {
          ...validSteps.fillMissingValues,
          params: { ...validSteps.fillMissingValues.params, replacement: { kind: "futureFill" } }
        } as unknown as TransformStep,
        new Map()
      )
    ).toContain("unsupported replacement kind");
    expect(
      remapStepColumnReferences(
        {
          ...validSteps.byExample,
          params: { ...validSteps.byExample.params, program: { kind: "futureExpression" } }
        } as unknown as TransformStep,
        new Map()
      )
    ).toContain("unsupported program kind");
  });

  it("remaps declared references without changing derived identities or reference-shaped predicate values", () => {
    const literal = { id: value.id, name: value.name };
    const saved = step("filterRows", {
      filterModel: {
        filters: [
          { column: value, type: "float", predicates: [{ kind: "predicate", operator: "equals", value: literal }] }
        ],
        sort: [{ column: { id: "c:step:derived:0", name: "result" }, direction: "asc", nulls: "last" }]
      }
    });
    const mapped = remapStepColumnReferences(saved, new Map([[value.id, { id: otherValue.id, name: value.name }]]));
    expect(isTransformStep(saved)).toBe(true);
    expect(mapped).toEqual({
      ...saved,
      params: {
        filterModel: {
          ...saved.params.filterModel,
          filters: [{ ...saved.params.filterModel.filters[0], column: { ...value, id: otherValue.id } }]
        }
      }
    });
    expect(literal).toEqual(value);
    expect(saved.params.filterModel.filters[0].column).toEqual(value);
  });
});
