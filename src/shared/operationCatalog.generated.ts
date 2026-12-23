/* Generated from protocol/openwrangler.v5.schema.json. Do not edit. */
import type { ColumnType, OperationKind } from "./protocol.generated";

export type OperationGroup =
  | "Rows / order"
  | "Columns / types"
  | "Categorical / text"
  | "Numeric / datetime"
  | "Reshape"
  | "Aggregation"
  | "By example"
  | "Custom";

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

export interface OperationCatalogItem {
  readonly kind: OperationKind;
  readonly title: string;
  readonly description: string;
  readonly group: OperationGroup;
  readonly icon: string;
  readonly required: readonly string[];
  readonly optional: readonly string[];
  readonly referenceFields: readonly string[];
  readonly referenceListFields: readonly string[];
  readonly columnTypes: readonly ColumnType[];
  readonly parameterSpecs: readonly OperationParameterSpec[];
}

export const operationGroups = Object.freeze([
  "Rows / order",
  "Columns / types",
  "Categorical / text",
  "Numeric / datetime",
  "Reshape",
  "Aggregation",
  "By example",
  "Custom"
]) satisfies readonly OperationGroup[];

export const formulaOperators = Object.freeze([
  "add",
  "subtract",
  "multiply",
  "divide",
  "modulo",
  "power"
]) as readonly string[];
export const predicateOperators = Object.freeze([
  "equals",
  "notEquals",
  "contains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "isNull",
  "isNotNull",
  "isNaN",
  "isNotNaN"
]) as readonly string[];
export const aggregationOperators = Object.freeze([
  "sum",
  "mean",
  "min",
  "max",
  "median",
  "count",
  "nUnique",
  "first",
  "last"
]) as readonly string[];

export const operationColumnTypes: Readonly<Partial<Record<OperationKind, readonly ColumnType[]>>> = Object.freeze({
  extractStructFields: Object.freeze(["struct"]) as readonly ColumnType[],
  explodeList: Object.freeze(["list"]) as readonly ColumnType[],
  formula: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  textLength: Object.freeze(["string"]) as readonly ColumnType[],
  oneHotEncode: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  multiLabelBinarize: Object.freeze(["string"]) as readonly ColumnType[],
  findReplace: Object.freeze(["string"]) as readonly ColumnType[],
  replaceMatches: Object.freeze([
    "string",
    "integer",
    "float",
    "boolean",
    "decimal",
    "date",
    "datetime"
  ]) as readonly ColumnType[],
  stripText: Object.freeze(["string"]) as readonly ColumnType[],
  splitText: Object.freeze(["string"]) as readonly ColumnType[],
  splitTextColumns: Object.freeze(["string"]) as readonly ColumnType[],
  extractRegexGroup: Object.freeze(["string"]) as readonly ColumnType[],
  capitalizeText: Object.freeze(["string"]) as readonly ColumnType[],
  lowerText: Object.freeze(["string"]) as readonly ColumnType[],
  upperText: Object.freeze(["string"]) as readonly ColumnType[],
  denseRank: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  minMaxScale: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  roundNumber: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  floorNumber: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  ceilNumber: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  formatDatetime: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
  pivotLonger: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  pivotWider: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  groupBy: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  byExample: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  sliceRows: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  combineColumns: Object.freeze(["string"]) as readonly ColumnType[],
  extractDatetimePart: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
  truncateDatetime: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
  dateDiff: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
  dateAdd: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
  convertTimezone: Object.freeze(["datetime"]) as readonly ColumnType[],
  windowFunction: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  binColumn: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
});

export const aggregationColumnTypes: Readonly<Record<string, readonly ColumnType[]>> = Object.freeze({
  sum: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  mean: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  median: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  min: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  max: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  count: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  nUnique: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  first: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[],
  last: Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary"
  ]) as readonly ColumnType[]
});

export const operationCatalog: readonly OperationCatalogItem[] = Object.freeze([
  Object.freeze({
    kind: "sortRows",
    title: "Sort rows",
    description: "Create a persistent multi-column ordering step.",
    group: "Rows / order",
    icon: "list-ordered",
    required: Object.freeze(["rules"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "rules", required: true, kind: "array", minItems: 1, uniqueItems: true })
    ])
  }),
  Object.freeze({
    kind: "filterRows",
    title: "Filter rows",
    description: "Commit the current viewing filters as an explicit step.",
    group: "Rows / order",
    icon: "filter",
    required: Object.freeze(["filterModel"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([Object.freeze({ name: "filterModel", required: true, kind: "object" })])
  }),
  Object.freeze({
    kind: "dropMissingRows",
    title: "Drop missing rows",
    description: "Remove rows with missing values in selected columns.",
    group: "Rows / order",
    icon: "clear-all",
    required: Object.freeze([]),
    optional: Object.freeze(["columns", "how"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: false, kind: "columnReferenceList", uniqueItems: true }),
      Object.freeze({ name: "how", required: false, kind: "enum", values: Object.freeze(["any", "all"]) })
    ])
  }),
  Object.freeze({
    kind: "fillMissingValues",
    title: "Fill missing values",
    description: "Fill missing cells using an option available for the column type.",
    group: "Rows / order",
    icon: "symbol-null",
    required: Object.freeze(["replacement"]),
    optional: Object.freeze(["column", "columns"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "dropDuplicates",
    title: "Drop duplicates",
    description: "Keep one row for each repeated value combination.",
    group: "Rows / order",
    icon: "copy",
    required: Object.freeze([]),
    optional: Object.freeze(["columns", "keep"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: false, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "keep", required: false, kind: "enum", values: Object.freeze(["first", "last", "none"]) })
    ])
  }),
  Object.freeze({
    kind: "markDuplicates",
    title: "Mark duplicates",
    description: "Flag every row whose selected values match another row.",
    group: "Rows / order",
    icon: "checklist",
    required: Object.freeze(["columns", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "selectColumns",
    title: "Select columns",
    description: "Keep selected columns in the chosen order.",
    group: "Columns / types",
    icon: "checklist",
    required: Object.freeze(["columns"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true })
    ])
  }),
  Object.freeze({
    kind: "dropColumns",
    title: "Drop columns",
    description: "Remove selected columns from the result.",
    group: "Columns / types",
    icon: "trash",
    required: Object.freeze(["columns"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true })
    ])
  }),
  Object.freeze({
    kind: "renameColumn",
    title: "Rename column",
    description: "Change a column name without touching the source.",
    group: "Columns / types",
    icon: "edit",
    required: Object.freeze(["column", "newName"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newName", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "cloneColumn",
    title: "Clone column",
    description: "Create a copy of a column under a new name.",
    group: "Columns / types",
    icon: "files",
    required: Object.freeze(["column", "newName"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newName", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "extractStructFields",
    title: "Extract Struct Fields",
    description:
      "Append selected scalar fields from Polars or DuckDB Structs or flat native R records, retaining the parent and rows.",
    group: "Columns / types",
    icon: "symbol-field",
    required: Object.freeze(["column", "fields"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["struct"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "fields", required: true, kind: "array", minItems: 1, maxItems: 64 })
    ])
  }),
  Object.freeze({
    kind: "explodeList",
    title: "Explode List",
    description:
      "Expand a Polars List or homogeneous native R list column into rows while repeating the other columns.",
    group: "Rows / order",
    icon: "table",
    required: Object.freeze(["column"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["list"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([Object.freeze({ name: "column", required: true, kind: "columnReference" })])
  }),
  Object.freeze({
    kind: "castColumn",
    title: "Convert type",
    description: "Convert values to a supported deterministic type.",
    group: "Columns / types",
    icon: "symbol-field",
    required: Object.freeze(["dtype"]),
    optional: Object.freeze(["column", "columns", "inputFormat"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "formula",
    title: "Formula column",
    description: "Create a numeric column from 1 to 8 ordered arithmetic terms.",
    group: "Columns / types",
    icon: "symbol-operator",
    required: Object.freeze(["leftColumn", "newColumn"]),
    optional: Object.freeze(["operator", "rightColumn", "value", "terms"]),
    referenceFields: Object.freeze(["leftColumn", "rightColumn"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "conditionalColumn",
    title: "Conditional column",
    description: "Create text labels or Boolean flags from one condition, with an explicit result for missing inputs.",
    group: "Columns / types",
    icon: "git-compare",
    required: Object.freeze([
      "column",
      "columnType",
      "predicate",
      "newColumn",
      "resultType",
      "trueValue",
      "falseValue",
      "missingValue"
    ]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "expression",
    title: "Expression column",
    description: "Build a typed arithmetic, function, or multi-branch CASE WHEN expression across columns.",
    group: "Columns / types",
    icon: "symbol-operator",
    required: Object.freeze(["newColumn", "resultType", "expression"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 }),
      Object.freeze({
        name: "resultType",
        required: true,
        kind: "enum",
        values: Object.freeze(["float", "string", "boolean"])
      }),
      Object.freeze({ name: "expression", required: true, kind: "object" })
    ])
  }),
  Object.freeze({
    kind: "textLength",
    title: "Text length",
    description: "Create a column containing character counts.",
    group: "Columns / types",
    icon: "symbol-numeric",
    required: Object.freeze(["column", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "oneHotEncode",
    title: "One-hot encode",
    description: "Expand categorical columns into indicator columns.",
    group: "Categorical / text",
    icon: "symbol-enum",
    required: Object.freeze(["columns"]),
    optional: Object.freeze(["prefixSeparator", "dropOriginal"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration",
      "binary"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "columns", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "prefixSeparator", required: false, kind: "string" }),
      Object.freeze({ name: "dropOriginal", required: false, kind: "boolean" })
    ])
  }),
  Object.freeze({
    kind: "multiLabelBinarize",
    title: "Multi-label binarize",
    description: "Expand delimiter-separated labels into indicators.",
    group: "Categorical / text",
    icon: "list-selection",
    required: Object.freeze(["column", "delimiter"]),
    optional: Object.freeze(["prefix", "dropOriginal"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "prefix", required: false, kind: "string" }),
      Object.freeze({ name: "dropOriginal", required: false, kind: "boolean" })
    ])
  }),
  Object.freeze({
    kind: "findReplace",
    title: "Find and replace",
    description: "Replace literal text or regular-expression matches.",
    group: "Categorical / text",
    icon: "replace-all",
    required: Object.freeze(["column", "find", "replacement"]),
    optional: Object.freeze(["regex", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "find", required: true, kind: "string" }),
      Object.freeze({ name: "replacement", required: true, kind: "string" }),
      Object.freeze({ name: "regex", required: false, kind: "boolean" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "replaceMatches",
    title: "Replace matches",
    description: "Replace Find matches in chosen columns or one cell, keeping each column's type.",
    group: "Categorical / text",
    icon: "replace",
    required: Object.freeze(["columns", "find", "replacement", "matchCase", "wholeCell", "spelling"]),
    optional: Object.freeze(["row"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "boolean",
      "decimal",
      "date",
      "datetime"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "stripText",
    title: "Strip text",
    description: "Remove surrounding whitespace or selected characters.",
    group: "Categorical / text",
    icon: "whitespace",
    required: Object.freeze([]),
    optional: Object.freeze(["column", "columns", "characters", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "splitText",
    title: "Split text",
    description: "Take one indexed part of delimiter-separated text.",
    group: "Categorical / text",
    icon: "split-horizontal",
    required: Object.freeze(["column", "delimiter", "index", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "index", required: true, kind: "integer", minimum: 0 }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "splitTextColumns",
    title: "Split text into columns",
    description:
      "Split text at a literal delimiter into 2 to 64 new columns, keeping the original; null and missing parts stay null, empty parts stay empty, and extra parts are ignored.",
    group: "Categorical / text",
    icon: "split-horizontal",
    required: Object.freeze(["column", "delimiter", "newColumns"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "delimiter", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "newColumns", required: true, kind: "array", minItems: 2, maxItems: 64, uniqueItems: true })
    ])
  }),
  Object.freeze({
    kind: "extractRegexGroup",
    title: "Extract regex group",
    description:
      "Retain the source and extract one capture group from the first leftmost match using Open Wrangler's portable regular-expression subset.",
    group: "Categorical / text",
    icon: "regex",
    required: Object.freeze(["column", "pattern", "group", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "pattern", required: true, kind: "string", minLength: 1, maxLength: 4096 }),
      Object.freeze({ name: "group", required: true, kind: "integer", minimum: 0, maximum: 9 }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1, maxLength: 1024 })
    ])
  }),
  Object.freeze({
    kind: "capitalizeText",
    title: "Capitalize",
    description: "Uppercase the first character and lowercase the rest.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: Object.freeze([]),
    optional: Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "lowerText",
    title: "Lowercase",
    description: "Convert text to lowercase.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: Object.freeze([]),
    optional: Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "upperText",
    title: "Uppercase",
    description: "Convert text to uppercase.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: Object.freeze([]),
    optional: Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "denseRank",
    title: "Dense rank",
    description: "Give equal numeric values equal ranks with no gaps, preserving row order.",
    group: "Numeric / datetime",
    icon: "symbol-numeric",
    required: Object.freeze(["column", "direction", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "direction", required: true, kind: "enum", values: Object.freeze(["asc", "desc"]) }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "minMaxScale",
    title: "Min-max scale",
    description: "Scale numeric values into the zero-to-one range.",
    group: "Numeric / datetime",
    icon: "graph",
    required: Object.freeze(["column"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "roundNumber",
    title: "Round",
    description: "Round numeric values to a selected precision.",
    group: "Numeric / datetime",
    icon: "symbol-numeric",
    required: Object.freeze([]),
    optional: Object.freeze(["column", "columns", "decimals", "newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "floorNumber",
    title: "Floor",
    description: "Round numeric values downward.",
    group: "Numeric / datetime",
    icon: "arrow-down",
    required: Object.freeze(["column"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "ceilNumber",
    title: "Ceiling",
    description: "Round numeric values upward.",
    group: "Numeric / datetime",
    icon: "arrow-up",
    required: Object.freeze(["column"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "formatDatetime",
    title: "Format datetime",
    description: "Format parsed dates and datetimes with strftime syntax.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["column", "format"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "format", required: true, kind: "string", minLength: 1 }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "pivotLonger",
    title: "Pivot longer",
    description: "Turn selected columns into rows, with one column for their names and one for their values.",
    group: "Reshape",
    icon: "table",
    required: Object.freeze(["columns", "labelColumn", "valueColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "pivotWider",
    title: "Pivot wider",
    description:
      "Turn one typed key column and one scalar value column into 2 to 64 explicitly declared outputs without aggregation.",
    group: "Reshape",
    icon: "table",
    required: Object.freeze(["namesFrom", "valuesFrom", "outputs"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["namesFrom", "valuesFrom"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "namesFrom", required: true, kind: "columnReference" }),
      Object.freeze({ name: "valuesFrom", required: true, kind: "columnReference" }),
      Object.freeze({ name: "outputs", required: true, kind: "array", minItems: 2, maxItems: 64 })
    ])
  }),
  Object.freeze({
    kind: "lookupColumns",
    title: "Look up columns",
    description:
      "Add columns from a CSV, TSV, Parquet or JSON Lines file by matching key columns, keeping every row and its order.",
    group: "Reshape",
    icon: "link",
    required: Object.freeze(["file", "keys", "columns"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "file", required: true, kind: "object" }),
      Object.freeze({ name: "keys", required: true, kind: "array", minItems: 1, maxItems: 8 }),
      Object.freeze({ name: "columns", required: true, kind: "array", minItems: 1, maxItems: 64 })
    ])
  }),
  Object.freeze({
    kind: "groupBy",
    title: "Group and aggregate",
    description: "Group by keys and calculate named aggregations.",
    group: "Aggregation",
    icon: "group-by-ref-type",
    required: Object.freeze(["keys", "aggregations"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["keys"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration",
      "binary"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "keys", required: true, kind: "columnReferenceList", minItems: 1, uniqueItems: true }),
      Object.freeze({ name: "aggregations", required: true, kind: "array", minItems: 1 })
    ])
  }),
  Object.freeze({
    kind: "byExample",
    title: "Transform by example",
    description: "Find a transformation matching your example inputs and outputs.",
    group: "By example",
    icon: "sparkle",
    required: Object.freeze(["sourceColumns", "newColumn", "examples"]),
    optional: Object.freeze(["program", "warnings", "candidateCount"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["sourceColumns"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration",
      "binary"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "customCode",
    title: "Custom code",
    description: "Run an engine-native step that assigns a dataframe to result.",
    group: "Custom",
    icon: "code",
    required: Object.freeze(["code"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "code", required: true, kind: "string", minLength: 1, maxLength: 65536 })
    ])
  }),
  Object.freeze({
    kind: "sliceRows",
    title: "Slice rows",
    description: "Keep the first or last rows, or a deterministic seeded random sample with optional stratification.",
    group: "Rows / order",
    icon: "list-ordered",
    required: Object.freeze(["mode"]),
    optional: Object.freeze(["count", "percentage", "seed", "stratifyColumn"]),
    referenceFields: Object.freeze(["stratifyColumn"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "mode", required: true, kind: "enum", values: Object.freeze(["first", "last", "random"]) }),
      Object.freeze({ name: "count", required: false, kind: "integer", minimum: 0, maximum: 9007199254740991 }),
      Object.freeze({ name: "percentage", required: false, kind: "number", maximum: 100 }),
      Object.freeze({ name: "seed", required: false, kind: "integer", minimum: 0, maximum: 2147483647 }),
      Object.freeze({ name: "stratifyColumn", required: false, kind: "columnReference" })
    ])
  }),
  Object.freeze({
    kind: "combineColumns",
    title: "Combine columns",
    description: "Join 2 to 16 text columns into a new text column with explicit missing-value handling.",
    group: "Categorical / text",
    icon: "list-selection",
    required: Object.freeze(["columns", "delimiter", "nullHandling", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze(["columns"]),
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "appendFile",
    title: "Append rows",
    description:
      "Stack rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, matching exact column names and widening compatible types.",
    group: "Rows / order",
    icon: "layers",
    required: Object.freeze([]),
    optional: Object.freeze(["file", "variable"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "file", required: false, kind: "object" }),
      Object.freeze({ name: "variable", required: false, kind: "string", minLength: 1, maxLength: 1024 })
    ])
  }),
  Object.freeze({
    kind: "joinTables",
    title: "Join tables",
    description:
      "Join rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, by matching typed keys with inner, left, right, full, semi, or anti joins.",
    group: "Reshape",
    icon: "git-compare",
    required: Object.freeze(["joinType", "keys", "columns"]),
    optional: Object.freeze(["file", "variable"]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "extractDatetimePart",
    title: "Extract datetime part",
    description:
      "Extract a calendar or clock integer component from date and datetime columns using ISO week and weekday rules.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["column", "part"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "part",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "truncateDatetime",
    title: "Truncate datetime",
    description: "Floor date and datetime columns to a calendar or clock boundary, with Monday-based weeks.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["column", "part"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({
        name: "part",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "month", "week", "day", "hour", "minute"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "dateDiff",
    title: "Date difference",
    description: "Measure the elapsed difference between two date or datetime columns in days, hours, or seconds.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["startColumn", "endColumn", "unit", "newColumn"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["startColumn", "endColumn"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "startColumn", required: true, kind: "columnReference" }),
      Object.freeze({ name: "endColumn", required: true, kind: "columnReference" }),
      Object.freeze({ name: "unit", required: true, kind: "enum", values: Object.freeze(["day", "hour", "second"]) }),
      Object.freeze({ name: "newColumn", required: true, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "dateAdd",
    title: "Add to date",
    description: "Shift date and datetime columns by a fixed calendar or clock interval with end-of-month clamping.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["column", "amount", "unit"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "amount", required: true, kind: "integer", minimum: -1000000, maximum: 1000000 }),
      Object.freeze({
        name: "unit",
        required: true,
        kind: "enum",
        values: Object.freeze(["year", "quarter", "month", "week", "day", "hour", "minute", "second"])
      }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "convertTimezone",
    title: "Convert timezone",
    description: "Convert date and datetime instants to a target IANA timezone, interpreting naive values as UTC.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: Object.freeze(["column", "timezone"]),
    optional: Object.freeze(["newColumn"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["datetime"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "column", required: true, kind: "columnReference" }),
      Object.freeze({ name: "timezone", required: true, kind: "string", minLength: 1, maxLength: 255 }),
      Object.freeze({ name: "newColumn", required: false, kind: "string", minLength: 1 })
    ])
  }),
  Object.freeze({
    kind: "windowFunction",
    title: "Window function",
    description:
      "Create a partitioned, ordered window calculation column with ranking, offsets, cumulative, rolling, change, and group-share functions.",
    group: "Aggregation",
    icon: "layers",
    required: Object.freeze(["function", "partitionBy", "orderBy", "newColumn"]),
    optional: Object.freeze(["column", "offset", "window"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze(["partitionBy"]),
    columnTypes: Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "binColumn",
    title: "Bin values",
    description: "Group numeric values into equal-width, quartile, decile, or custom threshold bins.",
    group: "Numeric / datetime",
    icon: "list-ordered",
    required: Object.freeze(["column", "method", "newColumn"]),
    optional: Object.freeze(["binCount", "quantile", "thresholds"]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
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
    ])
  }),
  Object.freeze({
    kind: "sqlQuery",
    title: "SQL query",
    description:
      "Query the current dataframe as df, workspace files, or connection tables with read-only DuckDB or Polars SQL.",
    group: "Custom",
    icon: "database",
    required: Object.freeze(["query"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze([]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze([]) as readonly ColumnType[],
    parameterSpecs: Object.freeze([
      Object.freeze({ name: "query", required: true, kind: "string", minLength: 1, maxLength: 65536 })
    ])
  })
]);

export const operationKinds = Object.freeze(operationCatalog.map(({ kind }) => kind)) as readonly OperationKind[];
