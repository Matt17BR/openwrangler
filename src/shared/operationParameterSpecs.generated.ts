/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */
import type { OperationKind } from "./protocol.generated";

export type OperationParameterKind =
  "columnReference" | "columnReferenceList" | "array" | "enum" | "string" | "integer" | "number" | "boolean" | "object";

export interface OperationParameterSpec {
  readonly name: string;
  readonly required: boolean;
  readonly kind: OperationParameterKind;
  readonly values?: readonly string[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
}

export const operationParameterSpecs: Readonly<Record<OperationKind, readonly OperationParameterSpec[]>> =
  Object.freeze({
    sortRows: Object.freeze([
      Object.freeze({ name: "rules", required: true, kind: "array", minItems: 1, uniqueItems: true })
    ]),
    filterRows: Object.freeze([Object.freeze({ name: "filterModel", required: true, kind: "object" })]),
    dropMissingRows: Object.freeze([
      Object.freeze({ name: "columns", required: false, kind: "columnReferenceList", uniqueItems: true }),
      Object.freeze({ name: "how", required: false, kind: "enum", values: Object.freeze(["any", "all"]) })
    ]),
    fillMissingValues: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "replacement", required: true, kind: "object" })
    ]),
    dropDuplicates: Object.freeze([
      Object.freeze({ name: "columns", required: false, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "keep", required: false, kind: "enum", values: Object.freeze(["first", "last", "none"]) })
    ]),
    markDuplicates: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    selectColumns: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true })
    ]),
    dropColumns: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true })
    ]),
    renameColumn: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newName", required: true, kind: "string", minLength: 1 })
    ]),
    cloneColumn: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newName", required: true, kind: "string", minLength: 1 })
    ]),
    extractStructFields: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "fields", required: true, kind: "array", minItems: 1, maxItems: 64 })
    ]),
    explodeList: Object.freeze([Object.freeze({ name: "column", required: true, kind: "columnReference" })]),
    castColumn: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({
        name: "dtype",
        required: true,
        kind: "enum",
        values: Object.freeze(["string", "integer", "float", "boolean", "date", "datetime"])
      }),
      Object.freeze({
        name: "inputFormat",
        required: false,
        kind: "enum",
        values: Object.freeze(["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"])
      })
    ]),
    formula: Object.freeze([
      Object.freeze({ name: "leftColumn", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "operator",
        required: false,
        kind: "enum",
        values: Object.freeze(["add", "subtract", "multiply", "divide", "modulo", "power"])
      }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "rightColumn", required: false, kind: "columnReference" }),
      Object.freeze({ name: "value", required: false, kind: "object" }),
      Object.freeze({ name: "terms", required: false, kind: "array", minItems: 1, maxItems: 8 })
    ]),
    conditionalColumn: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "columnType",
        required: true,
        kind: "enum",
        values: Object.freeze([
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
        ])
      }),
      Object.freeze({ name: "predicate", required: true, kind: "object" }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "resultType", required: true, kind: "enum", values: Object.freeze(["string", "boolean"]) }),
      Object.freeze({ name: "trueValue", required: true, kind: "object" }),
      Object.freeze({ name: "falseValue", required: true, kind: "object" }),
      Object.freeze({ name: "missingValue", required: true, kind: "object" })
    ]),
    expression: Object.freeze([
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({
        name: "resultType",
        required: true,
        kind: "enum",
        values: Object.freeze(["float", "string", "boolean"])
      }),
      Object.freeze({ name: "expression", required: true, kind: "object" })
    ]),
    textLength: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    oneHotEncode: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "prefixSeparator", required: false, kind: "string" }),
      Object.freeze({ name: "dropOriginal", required: false, kind: "boolean" })
    ]),
    multiLabelBinarize: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "prefix", required: false, kind: "string" }),
      Object.freeze({ name: "dropOriginal", required: false, kind: "boolean" })
    ]),
    findReplace: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "find", required: true, kind: "string" }),
      Object.freeze({ name: "replacement", required: true, kind: "string" }),
      Object.freeze({ name: "regex", required: false, kind: "boolean" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    replaceMatches: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "find", required: true, kind: "string", minLength: 1, maxLength: 1024 }),
      Object.freeze({ name: "replacement", required: true, kind: "string", maxLength: 1024 }),
      Object.freeze({ name: "matchCase", required: true, kind: "boolean" }),
      Object.freeze({ name: "wholeCell", required: true, kind: "boolean" }),
      Object.freeze({
        name: "spelling",
        required: true,
        kind: "enum",
        values: Object.freeze(["portable", "python", "r"])
      }),
      Object.freeze({ name: "row", required: false, kind: "integer", minimum: 0 })
    ]),
    stripText: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "characters", required: false, kind: "object" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    splitText: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "index", required: true, kind: "integer", minimum: 0 }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    splitTextColumns: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "newColumns", required: true, kind: "array", minItems: 2, maxItems: 64, uniqueItems: true })
    ]),
    extractRegexGroup: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "pattern", required: true, kind: "string", minLength: 1, maxLength: 4096 }),
      Object.freeze({ name: "group", required: true, kind: "integer", minimum: 0, maximum: 9 }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1, maxLength: 1024 })
    ]),
    capitalizeText: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    lowerText: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    upperText: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    denseRank: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "direction", required: true, kind: "enum", values: Object.freeze(["asc", "desc"]) }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    minMaxScale: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    roundNumber: Object.freeze([
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({
        name: "columns",
        required: false,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "decimals", required: false, kind: "integer" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    floorNumber: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    ceilNumber: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    formatDatetime: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "format", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    pivotLonger: Object.freeze([
      Object.freeze({
        name: "columns",
        required: true,
        kind: "columnReferenceList",
        minItems: 2,
        maxItems: 64,
        uniqueItems: true
      }),
      Object.freeze({ name: "labelColumn", required: true, kind: "string", minLength: 1, maxLength: 1024 }),
      Object.freeze({ name: "valueColumn", required: true, kind: "string", minLength: 1, maxLength: 1024 })
    ]),
    pivotWider: Object.freeze([
      Object.freeze({ name: "namesFrom", required: true, kind: "columnReference" }),
      Object.freeze({ name: "valuesFrom", required: true, kind: "columnReference" }),
      Object.freeze({ name: "outputs", required: true, kind: "array", minItems: 2, maxItems: 64 })
    ]),
    lookupColumns: Object.freeze([
      Object.freeze({ name: "file", required: true, kind: "object" }),
      Object.freeze({ name: "keys", required: true, kind: "array", minItems: 1, maxItems: 8 }),
      Object.freeze({ name: "columns", required: true, kind: "array", minItems: 1, maxItems: 64 })
    ]),
    groupBy: Object.freeze([
      Object.freeze({ name: "keys", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "aggregations", required: true, kind: "array", minItems: 1 })
    ]),
    byExample: Object.freeze([
      Object.freeze({
        name: "sourceColumns",
        required: true,
        kind: "columnReferenceList",
        minItems: 1,
        maxItems: 16,
        uniqueItems: true
      }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "examples", required: true, kind: "array", minItems: 2, maxItems: 64 }),
      Object.freeze({ name: "program", required: false, kind: "object" }),
      Object.freeze({ name: "warnings", required: false, kind: "array", maxItems: 64 }),
      Object.freeze({ name: "candidateCount", required: false, kind: "integer", minimum: 1 })
    ]),
    customCode: Object.freeze([
      Object.freeze({ name: "code", required: true, kind: "string", minLength: 1, maxLength: 65536 })
    ]),
    sliceRows: Object.freeze([
      Object.freeze({ name: "mode", required: true, kind: "enum", values: Object.freeze(["first", "last", "random"]) }),
      Object.freeze({ name: "count", required: false, kind: "integer", minimum: 0, maximum: 9007199254740991 }),
      Object.freeze({ name: "percentage", required: false, kind: "number", maximum: 100 }),
      Object.freeze({ name: "seed", required: false, kind: "integer", minimum: 0, maximum: 2147483647 }),
      Object.freeze({ name: "stratifyColumn", required: false, kind: "columnReference" })
    ]),
    combineColumns: Object.freeze([
      Object.freeze({
        name: "columns",
        required: true,
        kind: "columnReferenceList",
        minItems: 2,
        maxItems: 16,
        uniqueItems: true
      }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({
        name: "nullHandling",
        required: true,
        kind: "enum",
        values: Object.freeze(["skipNulls", "propagateNull", "emptyString"])
      }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    appendFile: Object.freeze([
      Object.freeze({ name: "file", required: false, kind: "object" }),
      Object.freeze({ name: "variable", required: false, kind: "string", minLength: 1, maxLength: 1024 })
    ]),
    joinTables: Object.freeze([
      Object.freeze({
        name: "joinType",
        required: true,
        kind: "enum",
        values: Object.freeze(["inner", "left", "right", "full", "semi", "anti"])
      }),
      Object.freeze({ name: "file", required: false, kind: "object" }),
      Object.freeze({ name: "variable", required: false, kind: "string", minLength: 1, maxLength: 1024 }),
      Object.freeze({ name: "keys", required: true, kind: "array", minItems: 1, maxItems: 8 }),
      Object.freeze({ name: "columns", required: true, kind: "array", maxItems: 64 })
    ]),
    extractDatetimePart: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "part",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    truncateDatetime: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "part",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "month", "week", "day", "hour", "minute"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    dateDiff: Object.freeze([
      Object.freeze({ name: "startColumn", required: true, kind: "columnReference" }),
      Object.freeze({ name: "endColumn", required: true, kind: "columnReference" }),
      Object.freeze({ name: "unit", required: true, kind: "enum", values: Object.freeze(["day", "hour", "second"]) }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    dateAdd: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "amount", required: true, kind: "integer", minimum: -1000000, maximum: 1000000 }),
      Object.freeze({
        name: "unit",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "quarter", "month", "week", "day", "hour", "minute", "second"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    convertTimezone: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "timezone", required: true, kind: "string", minLength: 1, maxLength: 255 }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ]),
    windowFunction: Object.freeze([
      Object.freeze({
        name: "function",
        required: true,
        kind: "enum",
        values: Object.freeze([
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
        ])
      }),
      Object.freeze({
        name: "partitionBy",
        required: true,
        kind: "columnReferenceList",
        minItems: 0,
        maxItems: 8,
        uniqueItems: true
      }),
      Object.freeze({ name: "orderBy", required: true, kind: "array", minItems: 0, maxItems: 8, uniqueItems: true }),
      Object.freeze({ name: "column", required: false, kind: "columnReference" }),
      Object.freeze({ name: "offset", required: false, kind: "integer", minimum: 1, maximum: 1000000 }),
      Object.freeze({ name: "window", required: false, kind: "integer", minimum: 1, maximum: 1000000 }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ]),
    binColumn: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "method",
        required: true,
        kind: "enum",
        values: Object.freeze(["equalWidth", "quantile", "custom"])
      }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "binCount", required: false, kind: "integer", minimum: 2, maximum: 64 }),
      Object.freeze({
        name: "quantile",
        required: false,
        kind: "enum",
        values: Object.freeze(["quartiles", "deciles"])
      }),
      Object.freeze({ name: "thresholds", required: false, kind: "array", minItems: 1, maxItems: 64 })
    ]),
    sqlQuery: Object.freeze([
      Object.freeze({ name: "query", required: true, kind: "string", minLength: 1, maxLength: 65536 })
    ])
  });
