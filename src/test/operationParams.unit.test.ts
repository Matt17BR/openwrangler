import { describe, expect, it, vi } from "vitest";
import { isTransformStep } from "../shared/protocolValidation";
import type { FilterModel } from "../shared/filterModel";
import type { ColumnSchema, OperationKind, TransformFilterModel } from "../shared/protocol";
import { buildParams, columnReferenceId, type OperationParamsFor } from "../webviews/operations/operationParams";

const city = { id: "c:city", name: "city" } as const;
const sales = { id: "c:sales", name: "sales" } as const;
const when = { id: "c:when", name: "when" } as const;
const units = { id: "c:units", name: "units" } as const;
const profit = { id: "c:profit", name: "profit" } as const;
const address = { id: "c:address", name: "address" } as const;
const items = { id: "c:items", name: " ^a.*$ 城市 " } as const;
const country = { id: "c:country", name: "country" } as const;
const later = { id: "c:later", name: "later" } as const;

const schema = [
  column(city, 0, "string", "String"),
  column(sales, 1, "float", "Float64"),
  column(when, 2, "datetime", "Datetime"),
  column(units, 3, "integer", "Int64"),
  column(profit, 4, "float", "Float64"),
  column(address, 5, "struct", "Struct"),
  column(items, 6, "list", "List(Int64)"),
  column(country, 7, "string", "String"),
  column(later, 8, "datetime", "Datetime")
] satisfies ColumnSchema[];

const emptyFilterModel: FilterModel = { filters: [], sort: [] };
const viewingFilterModel = {
  logic: "and",
  filters: [
    {
      column: "city",
      type: "string",
      predicates: [{ kind: "predicate", operator: "equals", value: "Milan" }]
    }
  ],
  sort: [{ column: "sales", direction: "desc", nulls: "first" }]
} satisfies FilterModel;

type FieldEntries = readonly (readonly [name: string, value: string])[];
type ParamsCase<Kind extends OperationKind> = {
  kind: Kind;
  fields: FieldEntries;
  expected: OperationParamsFor<Kind>;
  filterModel?: FilterModel;
  savedFilterModel?: TransformFilterModel;
};
type ParamsCases = { [Kind in OperationKind]: ParamsCase<Kind> };

const validCases: ParamsCases = {
  explodeList: { kind: "explodeList", fields: [["column", items.id]], expected: { column: items } },
  sortRows: {
    kind: "sortRows",
    fields: [
      ["sortColumn", "c:sales"],
      ["sortDirection", "desc"],
      ["sortNulls", "first"]
    ],
    expected: { rules: [{ column: sales, direction: "desc", nulls: "first" }] }
  },
  filterRows: {
    kind: "filterRows",
    fields: [["filterSource", "current"]],
    filterModel: viewingFilterModel,
    expected: {
      filterModel: {
        logic: "and",
        filters: [
          {
            column: city,
            type: "string",
            predicates: [{ kind: "predicate", operator: "equals", value: "Milan" }]
          }
        ],
        sort: [{ column: sales, direction: "desc", nulls: "first" }]
      }
    }
  },
  dropMissingRows: {
    kind: "dropMissingRows",
    fields: [
      ["columns", "c:city"],
      ["how", "all"]
    ],
    expected: { columns: [city], how: "all" }
  },
  fillMissingValues: {
    kind: "fillMissingValues",
    fields: [
      ["columns", "c:sales"],
      ["fillMode", "median"]
    ],
    expected: { columns: [sales], replacement: { kind: "median" } }
  },
  dropDuplicates: {
    kind: "dropDuplicates",
    fields: [
      ["columns", "c:city"],
      ["keep", "last"]
    ],
    expected: { columns: [city], keep: "last" }
  },
  markDuplicates: {
    kind: "markDuplicates",
    fields: [
      ["columns", "c:sales"],
      ["columns", "c:city"],
      ["newColumn", "is_duplicate"]
    ],
    expected: { columns: [sales, city], newColumn: "is_duplicate" },
    filterModel: viewingFilterModel
  },
  selectColumns: {
    kind: "selectColumns",
    fields: [
      ["columns", "c:sales"],
      ["columns", "c:city"]
    ],
    expected: { columns: [sales, city] }
  },
  dropColumns: {
    kind: "dropColumns",
    fields: [["columns", "c:when"]],
    expected: { columns: [when] }
  },
  renameColumn: {
    kind: "renameColumn",
    fields: [
      ["column", "c:city"],
      ["newName", "location"]
    ],
    expected: { column: city, newName: "location" }
  },
  cloneColumn: {
    kind: "cloneColumn",
    fields: [
      ["column", "c:city"],
      ["newName", "city_copy"]
    ],
    expected: { column: city, newName: "city_copy" }
  },
  extractStructFields: {
    kind: "extractStructFields",
    fields: [
      ["column", address.id],
      ["structField", " street "],
      ["structOutput", " Street "],
      ["structField", "^a.*$"],
      ["structOutput", "城市"]
    ],
    expected: {
      column: address,
      fields: [
        { field: " street ", newColumn: " Street " },
        { field: "^a.*$", newColumn: "城市" }
      ]
    }
  },
  castColumn: {
    kind: "castColumn",
    fields: [
      ["columns", "c:city"],
      ["dtype", "integer"]
    ],
    expected: { columns: [city], dtype: "integer" }
  },
  formula: {
    kind: "formula",
    fields: [
      ["leftColumn", "c:sales"],
      ["operator", "multiply"],
      ["operandMode", "column"],
      ["rightColumn", "c:units"],
      ["newColumn", "revenue"]
    ],
    expected: { leftColumn: sales, operator: "multiply", rightColumn: units, newColumn: "revenue" }
  },
  expression: {
    kind: "expression",
    fields: [
      ["newColumn", "revenue"],
      ["resultType", "float"],
      [
        "expression",
        JSON.stringify({
          kind: "call",
          function: "coalesce",
          arguments: [
            { kind: "column", column: sales, columnType: "float" },
            { kind: "literal", value: 0 }
          ]
        })
      ]
    ],
    expected: {
      newColumn: "revenue",
      resultType: "float",
      expression: {
        kind: "call",
        function: "coalesce",
        arguments: [
          { kind: "column", column: sales, columnType: "float" },
          { kind: "literal", value: 0 }
        ]
      }
    }
  },
  conditionalColumn: {
    kind: "conditionalColumn",
    fields: [
      ["column", "c:units"],
      ["columnType", "integer"],
      ["operator", "gte"],
      ["predicateValue", "9007199254740993"],
      ["newColumn", "label"],
      ["resultType", "string"],
      ["trueValueChoice", "string"],
      ["trueValue", "  high  "],
      ["falseValueChoice", "string"],
      ["falseValue", ""],
      ["missingValueChoice", "null"]
    ],
    expected: {
      column: units,
      columnType: "integer",
      predicate: { kind: "predicate", operator: "gte", value: "9007199254740993" },
      newColumn: "label",
      resultType: "string",
      trueValue: "  high  ",
      falseValue: "",
      missingValue: null
    },
    filterModel: viewingFilterModel
  },
  textLength: {
    kind: "textLength",
    fields: [
      ["column", "c:city"],
      ["newColumn", "city_length"]
    ],
    expected: { column: city, newColumn: "city_length" }
  },
  oneHotEncode: {
    kind: "oneHotEncode",
    fields: [
      ["columns", "c:city"],
      ["prefixSeparator", ""],
      ["dropOriginal", "on"]
    ],
    expected: { columns: [city], prefixSeparator: "", dropOriginal: true }
  },
  multiLabelBinarize: {
    kind: "multiLabelBinarize",
    fields: [
      ["column", "c:city"],
      ["delimiter", "|"],
      ["prefixMode", "custom"],
      ["prefix", ""],
      ["dropOriginal", "on"]
    ],
    expected: { column: city, delimiter: "|", prefix: "", dropOriginal: true }
  },
  findReplace: {
    kind: "findReplace",
    fields: [
      ["column", "c:city"],
      ["find", ""],
      ["replacement", "x"],
      ["regex", "on"],
      ["newColumn", ""]
    ],
    expected: { column: city, find: "", replacement: "x", regex: true }
  },
  replaceMatches: {
    kind: "replaceMatches",
    fields: [
      ["columns", "c:city"],
      ["columns", "c:sales"],
      ["find", "1"],
      ["replacement", "2"],
      ["wholeCell", "on"],
      ["language", "python"]
    ],
    expected: {
      columns: [city, sales],
      find: "1",
      replacement: "2",
      matchCase: false,
      wholeCell: true,
      spelling: "portable"
    }
  },
  stripText: {
    kind: "stripText",
    fields: [
      ["columns", "c:city"],
      ["characters", ""],
      ["newColumn", "trimmed"]
    ],
    expected: { columns: [city], newColumn: "trimmed" }
  },
  splitText: {
    kind: "splitText",
    fields: [
      ["column", "c:city"],
      ["delimiter", "-"],
      ["index", "2"],
      ["newColumn", "segment"]
    ],
    expected: { column: city, delimiter: "-", index: 2, newColumn: "segment" }
  },
  splitTextColumns: {
    kind: "splitTextColumns",
    fields: [
      ["column", "c:city"],
      ["delimiter", "-"],
      ["newColumns", "first"],
      ["newColumns", "second"]
    ],
    expected: { column: city, delimiter: "-", newColumns: ["first", "second"] }
  },
  pivotLonger: {
    kind: "pivotLonger",
    fields: [
      ["columns", "c:sales"],
      ["columns", "c:profit"],
      ["labelColumn", "metric"],
      ["valueColumn", "reading"]
    ],
    expected: { columns: [sales, profit], labelColumn: "metric", valueColumn: "reading" }
  },
  pivotWider: {
    kind: "pivotWider",
    fields: [
      ["namesFrom", "c:city"],
      ["valuesFrom", "c:sales"],
      ["pivotWiderKey", "Milan"],
      ["pivotWiderName", "milan_sales"],
      ["pivotWiderKey", "Paris"],
      ["pivotWiderName", "paris_sales"]
    ],
    expected: {
      namesFrom: city,
      valuesFrom: sales,
      outputs: [
        {
          key: {
            kind: "typedSelection",
            version: 1,
            columnType: "string",
            cell: { kind: "string", raw: "Milan", display: "Milan", isNull: false, isNaN: false }
          },
          name: "milan_sales"
        },
        {
          key: {
            kind: "typedSelection",
            version: 1,
            columnType: "string",
            cell: { kind: "string", raw: "Paris", display: "Paris", isNull: false, isNaN: false }
          },
          name: "paris_sales"
        }
      ]
    }
  },
  extractRegexGroup: {
    kind: "extractRegexGroup",
    fields: [
      ["column", "c:city"],
      ["pattern", "([A-Za-z]+)"],
      ["group", "1"],
      ["newColumn", "word"]
    ],
    expected: { column: city, pattern: "([A-Za-z]+)", group: 1, newColumn: "word" }
  },
  capitalizeText: optionalOutputCase("capitalizeText", "c:city", "capitalized", city),
  lowerText: optionalOutputCase("lowerText", "c:city", "lowered", city),
  upperText: optionalOutputCase("upperText", "c:city", "uppered", city),
  denseRank: {
    kind: "denseRank",
    fields: [
      ["column", "c:sales"],
      ["direction", "desc"],
      ["newColumn", "sales_rank"]
    ],
    expected: { column: sales, direction: "desc", newColumn: "sales_rank" },
    filterModel: viewingFilterModel
  },
  minMaxScale: optionalOutputCase("minMaxScale", "c:sales", "scaled", sales),
  roundNumber: {
    kind: "roundNumber",
    fields: [
      ["columns", "c:sales"],
      ["decimals", "3"],
      ["newColumn", "rounded"]
    ],
    expected: { columns: [sales], decimals: 3, newColumn: "rounded" }
  },
  binColumn: {
    kind: "binColumn",
    fields: [
      ["column", "c:sales"],
      ["method", "equalWidth"],
      ["binCount", "5"],
      ["newColumn", "sales_bin"]
    ],
    expected: { column: sales, method: "equalWidth", binCount: 5, newColumn: "sales_bin" }
  },
  floorNumber: optionalOutputCase("floorNumber", "c:sales", "floored", sales),
  ceilNumber: optionalOutputCase("ceilNumber", "c:sales", "ceiled", sales),
  formatDatetime: {
    kind: "formatDatetime",
    fields: [
      ["column", "c:when"],
      ["format", "%Y-%m-%d"],
      ["newColumn", "day"]
    ],
    expected: { column: when, format: "%Y-%m-%d", newColumn: "day" }
  },
  extractDatetimePart: {
    kind: "extractDatetimePart",
    fields: [
      ["column", "c:when"],
      ["part", "week"],
      ["newColumn", "week"]
    ],
    expected: { column: when, part: "week", newColumn: "week" }
  },
  truncateDatetime: {
    kind: "truncateDatetime",
    fields: [
      ["column", "c:when"],
      ["part", "month"],
      ["newColumn", "month_start"]
    ],
    expected: { column: when, part: "month", newColumn: "month_start" }
  },
  dateDiff: {
    kind: "dateDiff",
    fields: [
      ["startColumn", "c:when"],
      ["endColumn", "c:later"],
      ["unit", "hour"],
      ["newColumn", "gap"]
    ],
    expected: { startColumn: when, endColumn: later, unit: "hour", newColumn: "gap" }
  },
  dateAdd: {
    kind: "dateAdd",
    fields: [
      ["column", "c:when"],
      ["amount", "2"],
      ["unit", "month"],
      ["newColumn", "shifted"]
    ],
    expected: { column: when, amount: 2, unit: "month", newColumn: "shifted" }
  },
  convertTimezone: {
    kind: "convertTimezone",
    fields: [
      ["column", "c:when"],
      ["timezone", "Asia/Tokyo"],
      ["newColumn", "tokyo"]
    ],
    expected: { column: when, timezone: "Asia/Tokyo", newColumn: "tokyo" }
  },
  windowFunction: {
    kind: "windowFunction",
    fields: [
      ["function", "rolling_mean"],
      ["column", "c:sales"],
      ["window", "3"],
      ["partitionBy", "c:city"],
      ["windowOrderColumn", "c:when"],
      ["windowOrderDirection", "asc"],
      ["windowOrderNulls", "last"],
      ["newColumn", "rolling_sales"]
    ],
    expected: {
      function: "rolling_mean",
      partitionBy: [city],
      orderBy: [{ column: when, direction: "asc", nulls: "last" }],
      column: sales,
      window: 3,
      newColumn: "rolling_sales"
    }
  },
  lookupColumns: {
    kind: "lookupColumns",
    fields: [
      ["lookupFilePath", "/data/city regions.csv"],
      ["lookupFileFormat", "csv"],
      ["lookupKeyColumn", "c:city"],
      ["lookupKeyLookupColumn", "City"],
      ["lookupKeyColumn", "c:units"],
      ["lookupKeyLookupColumn", "units"],
      ["lookupOutputColumn", "region"],
      ["lookupOutputName", "region"],
      ["lookupOutputColumn", "sales"],
      ["lookupOutputName", "sales_lookup"]
    ],
    expected: {
      file: { path: "/data/city regions.csv", format: "csv" },
      keys: [
        { column: city, lookupColumn: "City" },
        { column: units, lookupColumn: "units" }
      ],
      columns: [
        { lookupColumn: "region", newColumn: "region" },
        { lookupColumn: "sales", newColumn: "sales_lookup" }
      ]
    }
  },
  groupBy: {
    kind: "groupBy",
    fields: [
      ["keys", "c:city"],
      ["aggregationColumn", "c:sales"],
      ["aggregationOperation", "sum"],
      ["aggregationAlias", "total"],
      ["aggregationColumn", "c:sales"],
      ["aggregationOperation", "mean"],
      ["aggregationAlias", "average"]
    ],
    expected: {
      keys: [city],
      aggregations: [
        { column: sales, operation: "sum", alias: "total" },
        { column: sales, operation: "mean", alias: "average" }
      ]
    }
  },
  byExample: {
    kind: "byExample",
    fields: [
      ["sourceColumns", "c:city"],
      ["sourceColumns", "c:units"],
      ["newColumn", "label"],
      [
        "examples",
        JSON.stringify([
          { inputs: ["Milan", 2], output: "Milan-2" },
          { inputs: ["Rome", 3], output: "Rome-3" }
        ])
      ]
    ],
    expected: {
      sourceColumns: [city, units],
      newColumn: "label",
      examples: [
        { inputs: ["Milan", 2], output: "Milan-2" },
        { inputs: ["Rome", 3], output: "Rome-3" }
      ]
    }
  },
  sliceRows: {
    kind: "sliceRows",
    fields: [
      ["mode", "random"],
      ["sampleBy", "percentage"],
      ["percentage", "62.5"],
      ["seed", "7"],
      ["stratifyColumn", "c:city"]
    ],
    expected: { mode: "random", percentage: 62.5, seed: 7, stratifyColumn: city }
  },
  combineColumns: {
    kind: "combineColumns",
    fields: [
      ["columns", "c:city"],
      ["columns", "c:country"],
      ["delimiter", " | "],
      ["nullHandling", "propagateNull"],
      ["newColumn", "location"]
    ],
    expected: {
      columns: [city, country],
      delimiter: " | ",
      nullHandling: "propagateNull",
      newColumn: "location"
    }
  },
  appendFile: {
    kind: "appendFile",
    fields: [
      ["appendSource", "file"],
      ["appendFilePath", "/data/extra rows.parquet"],
      ["appendFileFormat", "parquet"]
    ],
    expected: { file: { path: "/data/extra rows.parquet", format: "parquet" } }
  },
  joinTables: {
    kind: "joinTables",
    fields: [
      ["joinType", "left"],
      ["joinSource", "file"],
      ["joinFilePath", "/data/regions.parquet"],
      ["joinFileFormat", "parquet"],
      ["joinKeyColumn", "c:city"],
      ["joinKeyRightColumn", "region"],
      ["joinOutputColumn", "label"],
      ["joinOutputName", "region_label"]
    ],
    expected: {
      joinType: "left",
      file: { path: "/data/regions.parquet", format: "parquet" },
      keys: [{ column: city, rightColumn: "region" }],
      columns: [{ rightColumn: "label", newColumn: "region_label" }]
    }
  },
  customCode: {
    kind: "customCode",
    fields: [["code", "result = df"]],
    expected: { code: "result = df" }
  },
  sqlQuery: {
    kind: "sqlQuery",
    fields: [["query", "SELECT * FROM df WHERE sales > 0"]],
    expected: { query: "SELECT * FROM df WHERE sales > 0" }
  }
};

function column(
  reference: { readonly id: string; readonly name: string },
  position: number,
  type: ColumnSchema["type"],
  rawType: string
): ColumnSchema {
  return { ...reference, position, type, rawType, nullable: true };
}

function optionalOutputCase<
  Kind extends "capitalizeText" | "lowerText" | "upperText" | "minMaxScale" | "floorNumber" | "ceilNumber"
>(
  kind: Kind,
  columnId: string,
  newColumn: string,
  reference: { readonly id: string; readonly name: string }
): ParamsCase<Kind> {
  const text = kind === "capitalizeText" || kind === "lowerText" || kind === "upperText";
  return {
    kind,
    fields: [
      [text ? "columns" : "column", columnId],
      ["newColumn", newColumn]
    ],
    expected: (text
      ? { columns: [reference], newColumn }
      : { column: reference, newColumn }) as OperationParamsFor<Kind>
  };
}

function form(entries: FieldEntries): FormData {
  const result = new FormData();
  for (const [name, value] of entries) result.append(name, value);
  return result;
}

describe("buildParams", () => {
  it("keeps a Replace step portable only when Python and R show every column alike", () => {
    const replace = (entries: FieldEntries) =>
      buildParams("replaceMatches", form([["replacement", "x"], ...entries]), emptyFilterModel, schema);
    expect(
      replace([
        ["columns", "c:sales"],
        ["find", "1.5"],
        ["language", "r"]
      ]).spelling
    ).toBe("portable");
    expect(
      replace([
        ["columns", "c:sales"],
        ["find", "inf"],
        ["language", "r"]
      ]).spelling
    ).toBe("r");
    expect(
      replace([
        ["columns", "c:city"],
        ["columns", "c:when"],
        ["find", "0"],
        ["language", "python"]
      ]).spelling
    ).toBe("python");
    expect(
      replace([
        ["columns", "c:units"],
        ["find", "7"],
        ["row", "41"],
        ["language", "python"]
      ])
    ).toEqual({
      columns: [units],
      find: "7",
      replacement: "x",
      matchCase: false,
      wholeCell: false,
      spelling: "portable",
      row: 41
    });
    expect(() => replace([["find", "7"]])).toThrow("Replace matches requires at least one compatible column.");
  });

  it("retains a selected input date format and refuses a non-text source", () => {
    const fields = form([
      ["columns", city.id],
      ["dtype", "datetime"]
    ]);
    expect(buildParams("castColumn", fields, emptyFilterModel, schema)).toEqual({ columns: [city], dtype: "datetime" });
    fields.set("inputFormat", "DD/MM/YYYY");
    expect(buildParams("castColumn", fields, emptyFilterModel, schema)).toEqual({
      columns: [city],
      dtype: "datetime",
      inputFormat: "DD/MM/YYYY"
    });
    fields.set("columns", sales.id);
    expect(() => buildParams("castColumn", fields, emptyFilterModel, schema)).toThrow("requires a Text column");
    fields.set("inputFormat", "");
    expect(() => buildParams("castColumn", fields, emptyFilterModel, schema)).toThrow(
      "Convert type cannot turn sales into datetime."
    );
  });

  it.each(Object.values(validCases))("builds exact generated parameters for $kind", (testCase) => {
    expect(
      buildParams(
        testCase.kind,
        form(testCase.fields),
        testCase.filterModel ?? emptyFilterModel,
        schema,
        testCase.savedFilterModel
      )
    ).toEqual(testCase.expected);
  });

  it("validates datetime toolbox fields before preview", () => {
    const build = (kind: OperationKind, fields: FieldEntries) =>
      buildParams(kind, form(fields), emptyFilterModel, schema);
    expect(() =>
      build("extractDatetimePart", [
        ["column", "c:when"],
        ["part", "century"]
      ])
    ).toThrow("supported datetime part");
    expect(() =>
      build("truncateDatetime", [
        ["column", "c:when"],
        ["part", "second"]
      ])
    ).toThrow("supported truncation boundary");
    expect(() =>
      build("dateDiff", [
        ["startColumn", "c:when"],
        ["endColumn", "c:when"],
        ["unit", "day"],
        ["newColumn", "gap"]
      ])
    ).toThrow("distinct date or datetime columns");
    expect(() =>
      build("dateDiff", [
        ["startColumn", "c:when"],
        ["endColumn", "c:later"],
        ["unit", "minute"],
        ["newColumn", "gap"]
      ])
    ).toThrow("days, hours, or seconds");
    expect(() =>
      build("dateAdd", [
        ["column", "c:when"],
        ["amount", "1.5"],
        ["unit", "day"]
      ])
    ).toThrow("whole-number date shift");
    expect(() =>
      build("dateAdd", [
        ["column", "c:when"],
        ["amount", "1"],
        ["unit", "decade"]
      ])
    ).toThrow("supported date or clock unit");
    expect(() =>
      build("convertTimezone", [
        ["column", "c:when"],
        ["timezone", "Bad Zone"]
      ])
    ).toThrow("valid IANA timezone");
    expect(() =>
      build("convertTimezone", [
        ["column", "c:missing"],
        ["timezone", "UTC"]
      ])
    ).toThrow("no longer available");
  });

  it("refuses a non-List column before expansion preview", () => {
    expect(() => buildParams("explodeList", form([["column", city.id]]), emptyFilterModel, schema)).toThrow(
      "Choose a List column"
    );
  });

  it("refuses incomplete field pairs and a non-Struct parent before preview", () => {
    const fields = form(validCases.extractStructFields.fields);
    fields.set("column", city.id);
    expect(() => buildParams("extractStructFields", fields, emptyFilterModel, schema)).toThrow(
      "Choose a Struct column"
    );
    fields.set("column", address.id);
    fields.delete("structOutput");
    expect(() => buildParams("extractStructFields", fields, emptyFilterModel, schema)).toThrow("unique output names");
  });

  it("keeps nullary conditional results explicit and ignores inactive text inputs", () => {
    const fields = form(validCases.conditionalColumn.fields);
    fields.set("operator", "isNull");
    fields.set("resultType", "boolean");
    fields.set("trueValueChoice", "false");
    fields.set("falseValueChoice", "null");
    fields.set("missingValueChoice", "true");
    expect(buildParams("conditionalColumn", fields, viewingFilterModel, schema)).toEqual({
      column: units,
      columnType: "integer",
      predicate: { kind: "predicate", operator: "isNull" },
      newColumn: "label",
      resultType: "boolean",
      trueValue: false,
      falseValue: null,
      missingValue: true
    });
    fields.set("column", city.id);
    fields.set("columnType", "string");
    fields.set("operator", "equals");
    fields.set("predicateValue", "");
    expect(buildParams("conditionalColumn", fields, emptyFilterModel, schema).predicate).toEqual({
      kind: "predicate",
      operator: "equals",
      value: ""
    });
  });

  it.each([
    ["columnType", "float"],
    ["operator", "contains"],
    ["predicateValue", ""],
    ["resultType", "integer"],
    ["falseValueChoice", "false"],
    ["missingValueChoice", ""]
  ])("refuses incomplete or incompatible conditional form field %s", (name, value) => {
    const fields = form(validCases.conditionalColumn.fields);
    fields.set(name, value);
    expect(() => buildParams("conditionalColumn", fields, emptyFilterModel, schema)).toThrow();
  });

  it("rejects stale or malformed expression builder definitions", () => {
    const fields = form(validCases.expression.fields);
    fields.set(
      "expression",
      JSON.stringify({
        kind: "column",
        column: { ...sales, name: "renamed" },
        columnType: "float"
      })
    );
    expect(() => buildParams("expression", fields, emptyFilterModel, schema)).toThrow("no longer available");
    fields.set("expression", "{");
    expect(() => buildParams("expression", fields, emptyFilterModel, schema)).toThrow("valid JSON");
    fields.set("newColumn", "__open_wrangler_internal_row_id_bad");
    fields.set("expression", validCases.expression.fields[2]![1]);
    expect(() => buildParams("expression", fields, emptyFilterModel, schema)).toThrow("reserved private row-identity");
  });

  it("keeps an existing saved filter unless the form explicitly selects the current view", () => {
    const savedFilterModel = {
      filters: [{ column: city, type: "string", predicates: [] }],
      sort: []
    } satisfies TransformFilterModel;
    expect(buildParams("filterRows", form([]), viewingFilterModel, schema, savedFilterModel)).toEqual({
      filterModel: savedFilterModel
    });
    expect(
      buildParams("filterRows", form([["filterSource", "current"]]), viewingFilterModel, schema, savedFilterModel)
    ).toEqual(validCases.filterRows.expected);
  });

  it("drops inactive viewing filters and fails closed for missing or ambiguous viewing names", () => {
    const withInactive = {
      filters: [...viewingFilterModel.filters, { column: "city", type: "string", predicates: [] }],
      sort: []
    } satisfies FilterModel;
    expect(buildParams("filterRows", form([]), withInactive, schema)).toEqual({
      filterModel: { filters: validCases.filterRows.expected.filterModel.filters, sort: [] }
    });

    const missing = {
      filters: [],
      sort: [{ column: "missing", direction: "asc", nulls: "last" }]
    } satisfies FilterModel;
    expect(() => buildParams("filterRows", form([]), missing, schema)).toThrow(
      "Viewing query column “missing” is no longer available in the operation input."
    );
    const duplicates = [schema[0], { ...schema[1], id: "c:duplicate", name: "city" }];
    expect(() => buildParams("filterRows", form([]), viewingFilterModel, duplicates)).toThrow(
      "Viewing query column “city” is ambiguous because 2 input columns share that name."
    );
  });

  it("rejects stale stable IDs and missing required reference lists", () => {
    expect(() =>
      buildParams(
        "renameColumn",
        form([
          ["column", "c:missing"],
          ["newName", "renamed"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("The selected column is no longer available.");
    expect(() => buildParams("sortRows", form([]), emptyFilterModel, schema)).toThrow(
      "Sort rows requires at least one sort rule."
    );
    expect(() => buildParams("selectColumns", form([]), emptyFilterModel, schema)).toThrow(
      "Select columns requires at least one compatible column."
    );
    expect(() => buildParams("markDuplicates", form([["newColumn", "flag"]]), emptyFilterModel, schema)).toThrow(
      "Mark duplicates requires at least one compatible column."
    );
    expect(() =>
      buildParams(
        "markDuplicates",
        form([
          ["columns", "c:missing"],
          ["newColumn", "flag"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("The selected column is no longer available.");
  });

  it.each([
    ["9007199254740993", "9007199254740993"],
    ["-9007199254740993", "-9007199254740993"],
    ["+009007199254740993", "9007199254740993"],
    ["1152921504606846976", "1152921504606846976"],
    ["1152921504606846976.0", "1152921504606846976"],
    ["9007199254740993.0", "9007199254740992"],
    ["9007199254740991", 9007199254740991],
    ["-0", 0],
    ["2.5", 2.5],
    ["0.1", 0.1],
    ["1e3", 1000],
    ["1e20", "100000000000000000000"],
    ["1e21", 1e21],
    ["1e30", 1e30],
    ["1e-3", 0.001],
    ["1.0000000000000001", 1],
    [`1${"0".repeat(308)}`, `1${"0".repeat(308)}`]
  ])("preserves Formula literal %s through the actual JSON request", (scalar, expected) => {
    const params = buildParams(
      "formula",
      form([
        ["leftColumn", "c:sales"],
        ["operator", "modulo"],
        ["operandMode", "value"],
        ["value", String(scalar)],
        ["newColumn", "remainder"]
      ]),
      emptyFilterModel,
      schema
    );
    const wire: unknown = JSON.parse(JSON.stringify({ id: "literal", kind: "formula", params }));
    expect(wire).toEqual({
      id: "literal",
      kind: "formula",
      params: { leftColumn: sales, operator: "modulo", newColumn: "remainder", value: expected }
    });
    expect(isTransformStep(wire)).toBe(true);
  });

  it("bounds raw Formula text before interpreting its numeric value", () => {
    const fields = (value: string) =>
      form([
        ["leftColumn", "c:sales"],
        ["operator", "add"],
        ["value", value],
        ["newColumn", "result"]
      ]);
    expect(buildParams("formula", fields(`${"0".repeat(4095)}1`), emptyFilterModel, schema).value).toBe(1);
    const conversion = vi.spyOn(globalThis, "Number");
    let rejected: unknown;
    let conversionCount: number;
    try {
      buildParams("formula", fields(`${"0".repeat(4096)}1`), emptyFilterModel, schema);
    } catch (error) {
      rejected = error;
    } finally {
      conversionCount = conversion.mock.calls.length;
      conversion.mockRestore();
    }
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toContain("4096");
    expect(conversionCount).toBe(0);
  });

  it.each(["", "Infinity", "NaN"])("rejects Formula scalar %j", (scalar) => {
    expect(() =>
      buildParams(
        "formula",
        form([
          ["leftColumn", "c:sales"],
          ["operator", "add"],
          ["operandMode", "value"],
          ["value", scalar],
          ["newColumn", "result"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("Formula requires one finite numeric value or a right column.");
  });

  it("builds legacy single-term or chained Formula parameters from ordered term fields", () => {
    const legacy = buildParams(
      "formula",
      form([
        ["leftColumn", "c:sales"],
        ["newColumn", "adjusted"],
        ["formulaTermOperator", "multiply"],
        ["formulaTermMode", "value"],
        ["formulaTermValue", "2.5"],
        ["formulaTermColumn", ""]
      ]),
      emptyFilterModel,
      schema
    );
    expect(legacy).toEqual({
      leftColumn: sales,
      operator: "multiply",
      newColumn: "adjusted",
      value: 2.5
    });
    const legacyColumn = buildParams(
      "formula",
      form([
        ["leftColumn", "c:sales"],
        ["newColumn", "adjusted"],
        ["formulaTermOperator", "subtract"],
        ["formulaTermMode", "column"],
        ["formulaTermValue", ""],
        ["formulaTermColumn", "c:units"]
      ]),
      emptyFilterModel,
      schema
    );
    expect(legacyColumn).toEqual({
      leftColumn: sales,
      operator: "subtract",
      newColumn: "adjusted",
      rightColumn: units
    });
    const chained = buildParams(
      "formula",
      form([
        ["leftColumn", "c:sales"],
        ["newColumn", "adjusted"],
        ["formulaTermOperator", "multiply"],
        ["formulaTermMode", "column"],
        ["formulaTermValue", ""],
        ["formulaTermColumn", "c:units"],
        ["formulaTermOperator", "subtract"],
        ["formulaTermMode", "value"],
        ["formulaTermValue", "3"],
        ["formulaTermColumn", ""],
        ["formulaTermOperator", "power"],
        ["formulaTermMode", "value"],
        ["formulaTermValue", "2"],
        ["formulaTermColumn", ""]
      ]),
      emptyFilterModel,
      schema
    );
    expect(chained).toEqual({
      leftColumn: sales,
      newColumn: "adjusted",
      terms: [
        { operator: "multiply", rightColumn: units },
        { operator: "subtract", value: 3 },
        { operator: "power", value: 2 }
      ]
    });
    expect(isTransformStep({ id: "chain", kind: "formula", params: chained })).toBe(true);

    const chainedForm = (operators: string[]) => {
      const entries: [string, string][] = [
        ["leftColumn", "c:sales"],
        ["newColumn", "adjusted"]
      ];
      for (const operator of operators) {
        entries.push(
          ["formulaTermOperator", operator],
          ["formulaTermMode", "value"],
          ["formulaTermValue", "1"],
          ["formulaTermColumn", ""]
        );
      }
      return form(entries);
    };
    expect(() =>
      buildParams("formula", chainedForm(Array.from({ length: 9 }, () => "add")), emptyFilterModel, schema)
    ).toThrow("at most 8 terms");
    expect(() => buildParams("formula", chainedForm(["log"]), emptyFilterModel, schema)).toThrow(
      "supported formula operator"
    );
    expect(() =>
      buildParams(
        "formula",
        form([
          ["leftColumn", "c:sales"],
          ["newColumn", "adjusted"],
          ["formulaTermOperator", "add"],
          ["formulaTermMode", "value"],
          ["formulaTermValue", "1"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("incomplete");
    expect(() =>
      buildParams(
        "formula",
        form([
          ["leftColumn", "c:sales"],
          ["newColumn", "adjusted"],
          ["formulaTermOperator", "add"],
          ["formulaTermMode", "column"],
          ["formulaTermValue", ""],
          ["formulaTermColumn", ""]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("finite numeric value or a right column");
    expect(() =>
      buildParams(
        "formula",
        form([
          ["leftColumn", "c:sales"],
          ["newColumn", "adjusted"],
          ["formulaTermOperator", "add"],
          ["formulaTermMode", "other"],
          ["formulaTermValue", "1"],
          ["formulaTermColumn", ""]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("operand type");
  });

  it("rejects incomplete group aggregations", () => {
    expect(() =>
      buildParams(
        "groupBy",
        form([
          ["keys", "c:city"],
          ["aggregationColumn", "c:sales"],
          ["aggregationOperation", "sum"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("Group by requires at least one complete compatible aggregation.");
  });

  it("refuses an unchosen file, incomplete keys and new names already in the data", () => {
    const lookup = (fields: FieldEntries) => () =>
      buildParams(
        "lookupColumns",
        form([["lookupFilePath", "/data/regions.parquet"], ["lookupFileFormat", "parquet"], ...fields]),
        emptyFilterModel,
        schema
      );
    const key: FieldEntries = [
      ["lookupKeyColumn", "c:city"],
      ["lookupKeyLookupColumn", "city"]
    ];
    const output: FieldEntries = [
      ["lookupOutputColumn", "region"],
      ["lookupOutputName", "region"]
    ];
    expect(() => buildParams("lookupColumns", form([...key, ...output]), emptyFilterModel, schema)).toThrow(
      "Choose a lookup file first."
    );
    expect(lookup([["lookupKeyColumn", "c:city"], ...output])).toThrow("Match 1 to 8 key columns");
    expect(lookup([...key, ["lookupKeyColumn", "c:city"], ["lookupKeyLookupColumn", "other"], ...output])).toThrow(
      "Match each key column only once."
    );
    expect(lookup(key)).toThrow("Add 1 to 64 lookup columns.");
    expect(lookup([...key, ...output, ...output])).toThrow("Add each lookup column only once.");
    expect(lookup([...key, ["lookupOutputColumn", "region"], ["lookupOutputName", "SALES"]])).toThrow(
      "The data already has a column named sales. Rename new column 1."
    );
    expect(lookup([...key, ...output, ["lookupOutputColumn", "zone"], ["lookupOutputName", "Region"]])).toThrow(
      "Give each new column a different name."
    );
  });

  it("preserves optional-field omission and finite Formula scalar values", () => {
    expect(buildParams("dropMissingRows", form([["how", "any"]]), emptyFilterModel, schema)).toEqual({
      how: "any"
    });
    expect(buildParams("dropDuplicates", form([["keep", "first"]]), emptyFilterModel, schema)).toEqual({
      keep: "first"
    });
    expect(
      buildParams(
        "stripText",
        form([
          ["columns", "c:city"],
          ["characters", ""],
          ["newColumn", ""]
        ]),
        emptyFilterModel,
        schema
      )
    ).toEqual({ columns: [city] });
    expect(
      buildParams(
        "formula",
        form([
          ["leftColumn", "c:sales"],
          ["operator", "add"],
          ["operandMode", "value"],
          ["value", "2.5"],
          ["newColumn", "adjusted"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toEqual({ leftColumn: sales, operator: "add", value: 2.5, newColumn: "adjusted" });
  });

  it("rejects incomplete or ambiguous multi-output split forms before preview dispatch", () => {
    expect(() =>
      buildParams(
        "splitTextColumns",
        form([
          ["column", "c:city"],
          ["delimiter", ""],
          ["newColumns", "first"],
          ["newColumns", "second"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("requires a literal delimiter");
    expect(() =>
      buildParams(
        "splitTextColumns",
        form([
          ["column", "c:city"],
          ["delimiter", "-"],
          ["newColumns", "duplicate"],
          ["newColumns", "duplicate"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("requires 2 to 64 unique output names");
  });

  it.each([
    ["not JSON", "Examples must be valid JSON."],
    ["{}", "Examples JSON must be an array."],
    [JSON.stringify([{ inputs: ["one"], output: "one" }]), "By-example requires between 2 and 64 examples."],
    [
      JSON.stringify([
        { inputs: [], output: "one" },
        { inputs: [], output: "two" }
      ]),
      "Example 1 inputs must be an array with 1 values in source-column order."
    ],
    ['[{"inputs":[-0],"output":"one"},{"inputs":[1],"output":"two"}]', "negative zero is not supported"]
  ] as const)("rejects malformed by-example input %#", (examples, message) => {
    expect(() =>
      buildParams(
        "byExample",
        form([
          ["sourceColumns", "c:city"],
          ["newColumn", "example"],
          ["examples", examples]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow(message);
  });

  it.each([
    ['[{"inputs":[9007199254740993],"output":1},{"inputs":[2],"output":3}]', "9007199254740993"],
    ['[{"inputs":[-9007199254740992],"output":1},{"inputs":[2],"output":3}]', "-9007199254740992"],
    ['[{"inputs":[9.007199254740993e15],"output":1},{"inputs":[2],"output":3}]', "9.007199254740993e15"]
  ] as const)("rejects an unsafe by-example integer token %s", (examples, token) => {
    expect(() =>
      buildParams(
        "byExample",
        form([
          ["sourceColumns", "c:city"],
          ["newColumn", "example"],
          ["examples", examples]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow(
      `Integer token ${token} is outside JavaScript's exact safe range; use smaller examples to synthesize the same operation.`
    );
  });

  it("keeps numeric-looking by-example strings exact", () => {
    const examples = [
      { inputs: ["9007199254740993"], output: "9007199254740993" },
      { inputs: ["-9007199254740992"], output: "-9007199254740992" }
    ];
    expect(
      buildParams(
        "byExample",
        form([
          ["sourceColumns", "c:city"],
          ["newColumn", "example"],
          ["examples", JSON.stringify(examples)]
        ]),
        emptyFilterModel,
        schema
      )
    ).toEqual({ sourceColumns: [city], newColumn: "example", examples });
  });

  it("builds slice row modes with strict count, percentage, seed and stratify arguments", () => {
    const slice = (fields: FieldEntries) => buildParams("sliceRows", form(fields), emptyFilterModel, schema);
    expect(
      slice([
        ["mode", "first"],
        ["count", "5"]
      ])
    ).toEqual({ mode: "first", count: 5 });
    expect(
      slice([
        ["mode", "last"],
        ["count", "0"]
      ])
    ).toEqual({ mode: "last", count: 0 });
    expect(
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "3"],
        ["seed", "7"]
      ])
    ).toEqual({
      mode: "random",
      count: 3,
      seed: 7
    });
    expect(
      slice([
        ["mode", "random"],
        ["sampleBy", "percentage"],
        ["percentage", "62.5"],
        ["seed", "2147483647"],
        ["stratifyColumn", "c:city"]
      ])
    ).toEqual({ mode: "random", percentage: 62.5, seed: 2147483647, stratifyColumn: city });
    expect(
      slice([
        ["mode", "random"],
        ["percentage", "50"],
        ["seed", "0"],
        ["stratifyColumn", ""]
      ])
    ).toEqual({
      mode: "random",
      percentage: 50,
      seed: 0
    });

    expect(() => slice([["count", "1"]])).toThrow("first, last, or random mode");
    expect(() =>
      slice([
        ["mode", "middle"],
        ["count", "1"]
      ])
    ).toThrow("first, last, or random mode");
    expect(() =>
      slice([
        ["mode", "first"],
        ["count", ""]
      ])
    ).toThrow("non-negative whole-row count");
    expect(() =>
      slice([
        ["mode", "last"],
        ["count", "-1"]
      ])
    ).toThrow("non-negative whole-row count");
    expect(() =>
      slice([
        ["mode", "first"],
        ["count", "1.5"]
      ])
    ).toThrow("non-negative whole-row count");
    expect(() =>
      slice([
        ["mode", "first"],
        ["count", "9007199254740992"]
      ])
    ).toThrow("non-negative whole-row count");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "3"]
      ])
    ).toThrow("seed from 0 to 2147483647");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "3"],
        ["seed", "-1"]
      ])
    ).toThrow("seed from 0 to 2147483647");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "3"],
        ["seed", "2147483648"]
      ])
    ).toThrow("seed from 0 to 2147483647");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "3"],
        ["seed", "1.5"]
      ])
    ).toThrow("seed from 0 to 2147483647");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "other"],
        ["seed", "1"]
      ])
    ).toThrow("row count or percentage");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "percentage"],
        ["percentage", "0"],
        ["seed", "1"]
      ])
    ).toThrow("greater than 0 and at most 100");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "percentage"],
        ["percentage", "101"],
        ["seed", "1"]
      ])
    ).toThrow("greater than 0 and at most 100");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "percentage"],
        ["seed", "1"],
        ["percentage", "abc"]
      ])
    ).toThrow("greater than 0 and at most 100");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "percentage"],
        ["percentage", "50"],
        ["seed", "1"]
      ])
    ).not.toThrow();
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "2"],
        ["seed", "1"],
        ["stratifyColumn", "c:address"]
      ])
    ).toThrow("orderable scalar column");
    expect(() =>
      slice([
        ["mode", "random"],
        ["sampleBy", "count"],
        ["count", "2"],
        ["seed", "1"],
        ["stratifyColumn", "c:stale"]
      ])
    ).toThrow("no longer available");
  });

  it("builds append file and live variable sources and rejects missing or invalid selections", () => {
    expect(
      buildParams(
        "appendFile",
        form([
          ["appendSource", "variable"],
          ["appendVariable", "other_df"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toEqual({ variable: "other_df" });
    expect(
      buildParams(
        "appendFile",
        form([
          ["appendSource", "file"],
          ["appendFilePath", "/data/extra.jsonl"],
          ["appendFileFormat", "jsonl"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toEqual({ file: { path: "/data/extra.jsonl", format: "jsonl" } });
    expect(() => buildParams("appendFile", form([["appendSource", "file"]]), emptyFilterModel, schema)).toThrow(
      "Choose a file to append first."
    );
    expect(() =>
      buildParams(
        "appendFile",
        form([
          ["appendSource", "file"],
          ["appendFilePath", "/data/extra.txt"],
          ["appendFileFormat", "csv"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("matching extension");
    expect(() => buildParams("appendFile", form([["appendSource", "variable"]]), emptyFilterModel, schema)).toThrow(
      "Enter the name of a live dataframe"
    );
    expect(() =>
      buildParams(
        "appendFile",
        form([
          ["appendSource", "variable"],
          ["appendVariable", "bad\nname"]
        ]),
        emptyFilterModel,
        schema
      )
    ).toThrow("single-line");
  });

  it("builds join tables for file and live variable sources and rejects unsafe selections", () => {
    const join = (fields: FieldEntries) => buildParams("joinTables", form(fields), emptyFilterModel, schema);
    const source = [
      ["joinSource", "file"],
      ["joinFilePath", "/data/regions.csv"],
      ["joinFileFormat", "csv"]
    ] as const;
    const keys = [
      ["joinKeyColumn", "c:city"],
      ["joinKeyRightColumn", "region"]
    ] as const;
    expect(
      join([
        ["joinType", "semi"],
        ["joinSource", "variable"],
        ["joinVariable", "other_df"],
        ...keys,
        ["joinOutputColumn", "ignored"],
        ["joinOutputName", "ignored_output"]
      ])
    ).toEqual({
      joinType: "semi",
      variable: "other_df",
      keys: [{ column: city, rightColumn: "region" }],
      columns: []
    });
    expect(
      join([
        ["joinType", "inner"],
        ...source,
        ["joinKeyColumn", "c:city"],
        ["joinKeyRightColumn", "city_name"],
        ["joinKeyColumn", "c:country"],
        ["joinKeyRightColumn", "country_name"],
        ["joinOutputColumn", "label"],
        ["joinOutputName", "region_label"]
      ])
    ).toEqual({
      joinType: "inner",
      file: { path: "/data/regions.csv", format: "csv" },
      keys: [
        { column: city, rightColumn: "city_name" },
        { column: country, rightColumn: "country_name" }
      ],
      columns: [{ rightColumn: "label", newColumn: "region_label" }]
    });
    const joined = (fields: FieldEntries) => join([["joinType", "left"], ...source, ...keys, ...fields]);
    expect(() => join([["joinType", "cross"], ...source, ...keys])).toThrow("Choose a join type");
    expect(() => join([["joinType", "left"], ["joinSource", "file"], ...keys])).toThrow("Choose a file to join first");
    expect(() =>
      join([
        ["joinType", "left"],
        ["joinSource", "file"],
        ["joinFilePath", "/data/regions.txt"],
        ["joinFileFormat", "csv"],
        ...keys
      ])
    ).toThrow("matching extension");
    expect(() => join([["joinType", "left"], ["joinSource", "variable"], ...keys])).toThrow("name of a live dataframe");
    expect(() => join([["joinType", "left"], ["joinSource", "other"], ...keys])).toThrow(
      "Choose a file or live dataframe"
    );
    expect(() =>
      join([["joinType", "left"], ...source, ["joinKeyColumn", "c:city"], ["joinKeyRightColumn", ""]])
    ).toThrow("right column for every join key");
    expect(() =>
      join([["joinType", "left"], ...source, ["joinKeyColumn", "c:sales"], ["joinKeyRightColumn", "amount"]])
    ).toThrow("float");
    expect(() =>
      join([
        ["joinType", "left"],
        ...source,
        ["joinKeyColumn", "c:city"],
        ["joinKeyRightColumn", "region"],
        ["joinKeyColumn", "c:city"],
        ["joinKeyRightColumn", "region_copy"]
      ])
    ).toThrow("distinct key");
    expect(() =>
      join([
        ["joinType", "left"],
        ...source,
        ["joinKeyColumn", "c:city"],
        ["joinKeyRightColumn", "region"],
        ["joinKeyColumn", "c:country"],
        ["joinKeyRightColumn", "region"]
      ])
    ).toThrow("distinct right key");
    expect(() =>
      joined([
        ["joinOutputColumn", "label"],
        ["joinOutputName", "city"]
      ])
    ).toThrow("already has a column named city");
    expect(() =>
      joined([
        ["joinOutputColumn", "a"],
        ["joinOutputName", "shared"],
        ["joinOutputColumn", "b"],
        ["joinOutputName", "SHARED"]
      ])
    ).toThrow("different name");
    expect(() =>
      joined([
        ["joinOutputColumn", "a"],
        ["joinOutputName", "fresh"],
        ["joinOutputColumn", "a"],
        ["joinOutputName", "fresh2"]
      ])
    ).toThrow("each right column only once");
    expect(() =>
      joined([
        ["joinOutputColumn", "a"],
        ["joinOutputName", "__open_wrangler_internal_row_id_x"]
      ])
    ).toThrow("private row-identity prefix");
    expect(() =>
      joined([
        ["joinOutputColumn", "a"],
        ["joinOutputName", "line\nbreak"]
      ])
    ).toThrow("single-line");
  });

  it("builds combine columns and rejects counts, duplicates, non-text columns and missing names", () => {
    const combine = (fields: FieldEntries) => buildParams("combineColumns", form(fields), emptyFilterModel, schema);
    expect(
      combine([
        ["columns", "c:city"],
        ["columns", "c:country"],
        ["delimiter", " | "],
        ["nullHandling", "propagateNull"],
        ["newColumn", "location"]
      ])
    ).toEqual({
      columns: [city, country],
      delimiter: " | ",
      nullHandling: "propagateNull",
      newColumn: "location"
    });
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("2 to 16 text columns");
    expect(() =>
      combine([
        ...Array.from({ length: 17 }, () => ["columns", "c:city"] as const),
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("2 to 16 text columns");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:city"],
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("distinct input columns");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:sales"],
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("only text columns");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:country"],
        ["delimiter", ""],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("requires a delimiter");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:country"],
        ["delimiter", ","],
        ["nullHandling", "other"],
        ["newColumn", "x"]
      ])
    ).toThrow("how combine columns handles missing values");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:country"],
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", ""]
      ])
    ).toThrow("requires a new column name");
    expect(() =>
      combine([
        ["columns", "c:city"],
        ["columns", "c:stale"],
        ["delimiter", ","],
        ["nullHandling", "skipNulls"],
        ["newColumn", "x"]
      ])
    ).toThrow("no longer available");
  });

  it("validates window function form function combinations, bounds, types, and outputs", () => {
    const build = (fields: FieldEntries) => buildParams("windowFunction", form(fields), emptyFilterModel, schema);
    expect(
      build([
        ["function", "row_number"],
        ["newColumn", "rn"]
      ])
    ).toEqual({ function: "row_number", partitionBy: [], orderBy: [], newColumn: "rn" });
    expect(
      build([
        ["function", "lead"],
        ["column", "c:city"],
        ["offset", "2"],
        ["newColumn", "next_city"]
      ])
    ).toEqual({
      function: "lead",
      partitionBy: [],
      orderBy: [],
      column: city,
      offset: 2,
      newColumn: "next_city"
    });
    expect(() =>
      build([
        ["function", "median"],
        ["newColumn", "x"]
      ])
    ).toThrow("supported window function");
    expect(() =>
      build([
        ["function", "rolling_mean"],
        ["column", "c:sales"],
        ["window", "0"],
        ["newColumn", "rolling"]
      ])
    ).toThrow("rolling window");
    expect(() =>
      build([
        ["function", "lag"],
        ["column", "c:sales"],
        ["offset", "1000001"],
        ["newColumn", "previous"]
      ])
    ).toThrow("window offset");
    expect(() =>
      build([
        ["function", "cumsum"],
        ["column", "c:city"],
        ["newColumn", "total"]
      ])
    ).toThrow("requires a numeric column");
    expect(() =>
      build([
        ["function", "row_number"],
        ["newColumn", ""]
      ])
    ).toThrow("require a new column name");
  });

  it("extracts saved reference IDs and fails closed for a future operation kind", () => {
    expect(columnReferenceId(city)).toBe("c:city");
    expect(columnReferenceId({ id: 1 })).toBeUndefined();
    expect(columnReferenceId(null)).toBeUndefined();
    expect(() =>
      buildParams("futureOperation" as OperationKind, form([["code", "result = df"]]), emptyFilterModel, schema)
    ).toThrow("Unsupported operation kind: futureOperation");
  });
});
