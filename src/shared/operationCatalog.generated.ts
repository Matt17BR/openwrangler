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
}

export const operationGroups = /*#__PURE__*/ Object.freeze([
  "Rows / order",
  "Columns / types",
  "Categorical / text",
  "Numeric / datetime",
  "Reshape",
  "Aggregation",
  "By example",
  "Custom"
]) satisfies readonly OperationGroup[];

export const formulaOperators = /*#__PURE__*/ Object.freeze([
  "add",
  "subtract",
  "multiply",
  "divide",
  "modulo",
  "power"
]) as readonly string[];
export const predicateOperators = /*#__PURE__*/ Object.freeze([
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
export const aggregationOperators = /*#__PURE__*/ Object.freeze([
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

export const operationColumnTypes: Readonly<Partial<Record<OperationKind, readonly ColumnType[]>>> =
  /*#__PURE__*/ Object.freeze({
    extractStructFields: /*#__PURE__*/ Object.freeze(["struct"]) as readonly ColumnType[],
    explodeList: /*#__PURE__*/ Object.freeze(["list"]) as readonly ColumnType[],
    formula: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    textLength: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    oneHotEncode: /*#__PURE__*/ Object.freeze([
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
    multiLabelBinarize: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    findReplace: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    replaceMatches: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "boolean",
      "decimal",
      "date",
      "datetime"
    ]) as readonly ColumnType[],
    stripText: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    splitText: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    splitTextColumns: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    extractRegexGroup: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    capitalizeText: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    lowerText: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    upperText: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    denseRank: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    minMaxScale: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    roundNumber: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    floorNumber: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    ceilNumber: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
    formatDatetime: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    pivotLonger: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    pivotWider: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    groupBy: /*#__PURE__*/ Object.freeze([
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
    byExample: /*#__PURE__*/ Object.freeze([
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
    sliceRows: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    combineColumns: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[],
    extractDatetimePart: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    truncateDatetime: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    dateDiff: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    dateAdd: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[],
    convertTimezone: /*#__PURE__*/ Object.freeze(["datetime"]) as readonly ColumnType[],
    windowFunction: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[],
    binColumn: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  });

export const aggregationColumnTypes: Readonly<Record<string, readonly ColumnType[]>> = /*#__PURE__*/ Object.freeze({
  sum: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  mean: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  median: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[],
  min: /*#__PURE__*/ Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  max: /*#__PURE__*/ Object.freeze([
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration"
  ]) as readonly ColumnType[],
  count: /*#__PURE__*/ Object.freeze([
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
  nUnique: /*#__PURE__*/ Object.freeze([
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
  first: /*#__PURE__*/ Object.freeze([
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
  last: /*#__PURE__*/ Object.freeze([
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

export const operationTitles: Readonly<Record<OperationKind, string>> = /*#__PURE__*/ Object.freeze({
  sortRows: "Sort rows",
  filterRows: "Filter rows",
  dropMissingRows: "Drop missing rows",
  fillMissingValues: "Fill missing values",
  dropDuplicates: "Drop duplicates",
  markDuplicates: "Mark duplicates",
  selectColumns: "Select columns",
  dropColumns: "Drop columns",
  renameColumn: "Rename column",
  cloneColumn: "Clone column",
  extractStructFields: "Extract struct fields",
  explodeList: "Explode list",
  castColumn: "Convert type",
  formula: "Formula column",
  conditionalColumn: "Conditional column",
  expression: "Expression column",
  textLength: "Text length",
  oneHotEncode: "One-hot encode",
  multiLabelBinarize: "Multi-label binarize",
  findReplace: "Find and replace",
  replaceMatches: "Replace matches",
  stripText: "Strip text",
  splitText: "Split text",
  splitTextColumns: "Split text into columns",
  extractRegexGroup: "Extract regex group",
  capitalizeText: "Capitalize",
  lowerText: "Lowercase",
  upperText: "Uppercase",
  denseRank: "Dense rank",
  minMaxScale: "Min-max scale",
  roundNumber: "Round",
  floorNumber: "Floor",
  ceilNumber: "Ceiling",
  formatDatetime: "Format datetime",
  pivotLonger: "Pivot longer",
  pivotWider: "Pivot wider",
  lookupColumns: "Look up columns",
  groupBy: "Group and aggregate",
  byExample: "Transform by example",
  customCode: "Custom code",
  sliceRows: "Slice rows",
  combineColumns: "Combine columns",
  appendFile: "Append rows",
  joinTables: "Join tables",
  extractDatetimePart: "Extract datetime part",
  truncateDatetime: "Truncate datetime",
  dateDiff: "Date difference",
  dateAdd: "Add to date",
  convertTimezone: "Convert timezone",
  windowFunction: "Window function",
  binColumn: "Bin values",
  sqlQuery: "SQL query"
});

export const operationCatalog: readonly OperationCatalogItem[] = /*#__PURE__*/ Object.freeze([
  /*#__PURE__*/ Object.freeze({
    kind: "sortRows",
    title: "Sort rows",
    description: "Create a persistent multi-column ordering step.",
    group: "Rows / order",
    icon: "list-ordered",
    required: /*#__PURE__*/ Object.freeze(["rules"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "filterRows",
    title: "Filter rows",
    description: "Commit the current viewing filters as an explicit step.",
    group: "Rows / order",
    icon: "filter",
    required: /*#__PURE__*/ Object.freeze(["filterModel"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "dropMissingRows",
    title: "Drop missing rows",
    description: "Remove rows with missing values in selected columns.",
    group: "Rows / order",
    icon: "clear-all",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["columns", "how"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "fillMissingValues",
    title: "Fill missing values",
    description: "Fill missing cells using an option available for the column type.",
    group: "Rows / order",
    icon: "symbol-null",
    required: /*#__PURE__*/ Object.freeze(["replacement"]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "dropDuplicates",
    title: "Drop duplicates",
    description: "Keep one row for each repeated value combination.",
    group: "Rows / order",
    icon: "copy",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["columns", "keep"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "markDuplicates",
    title: "Mark duplicates",
    description: "Flag every row whose selected values match another row.",
    group: "Rows / order",
    icon: "checklist",
    required: /*#__PURE__*/ Object.freeze(["columns", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "selectColumns",
    title: "Select columns",
    description: "Keep selected columns in the chosen order.",
    group: "Columns / types",
    icon: "checklist",
    required: /*#__PURE__*/ Object.freeze(["columns"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "dropColumns",
    title: "Drop columns",
    description: "Remove selected columns from the result.",
    group: "Columns / types",
    icon: "trash",
    required: /*#__PURE__*/ Object.freeze(["columns"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "renameColumn",
    title: "Rename column",
    description: "Change a column name without touching the source.",
    group: "Columns / types",
    icon: "edit",
    required: /*#__PURE__*/ Object.freeze(["column", "newName"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "cloneColumn",
    title: "Clone column",
    description: "Create a copy of a column under a new name.",
    group: "Columns / types",
    icon: "files",
    required: /*#__PURE__*/ Object.freeze(["column", "newName"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "extractStructFields",
    title: "Extract struct fields",
    description:
      "Append selected scalar fields from Polars or DuckDB Structs or flat native R records, retaining the parent and rows.",
    group: "Columns / types",
    icon: "symbol-field",
    required: /*#__PURE__*/ Object.freeze(["column", "fields"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["struct"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "explodeList",
    title: "Explode list",
    description:
      "Expand a Polars List or homogeneous native R list column into rows while repeating the other columns.",
    group: "Rows / order",
    icon: "table",
    required: /*#__PURE__*/ Object.freeze(["column"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["list"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "castColumn",
    title: "Convert type",
    description: "Convert values to a supported deterministic type.",
    group: "Columns / types",
    icon: "symbol-field",
    required: /*#__PURE__*/ Object.freeze(["dtype"]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "inputFormat"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "formula",
    title: "Formula column",
    description: "Create a numeric column from 1 to 8 ordered arithmetic terms.",
    group: "Columns / types",
    icon: "symbol-operator",
    required: /*#__PURE__*/ Object.freeze(["leftColumn", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze(["operator", "rightColumn", "value", "terms"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["leftColumn", "rightColumn"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "conditionalColumn",
    title: "Conditional column",
    description: "Create text labels or Boolean flags from one condition, with an explicit result for missing inputs.",
    group: "Columns / types",
    icon: "git-compare",
    required: /*#__PURE__*/ Object.freeze([
      "column",
      "columnType",
      "predicate",
      "newColumn",
      "resultType",
      "trueValue",
      "falseValue",
      "missingValue"
    ]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "expression",
    title: "Expression column",
    description: "Build a typed arithmetic, function, or multi-branch CASE WHEN expression across columns.",
    group: "Columns / types",
    icon: "symbol-operator",
    required: /*#__PURE__*/ Object.freeze(["newColumn", "resultType", "expression"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "textLength",
    title: "Text length",
    description: "Create a column containing character counts.",
    group: "Columns / types",
    icon: "symbol-numeric",
    required: /*#__PURE__*/ Object.freeze(["column", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "oneHotEncode",
    title: "One-hot encode",
    description: "Expand categorical columns into indicator columns.",
    group: "Categorical / text",
    icon: "symbol-enum",
    required: /*#__PURE__*/ Object.freeze(["columns"]),
    optional: /*#__PURE__*/ Object.freeze(["prefixSeparator", "dropOriginal"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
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
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "multiLabelBinarize",
    title: "Multi-label binarize",
    description: "Expand delimiter-separated labels into indicators.",
    group: "Categorical / text",
    icon: "list-selection",
    required: /*#__PURE__*/ Object.freeze(["column", "delimiter"]),
    optional: /*#__PURE__*/ Object.freeze(["prefix", "dropOriginal"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "findReplace",
    title: "Find and replace",
    description: "Replace literal text or regular-expression matches.",
    group: "Categorical / text",
    icon: "replace-all",
    required: /*#__PURE__*/ Object.freeze(["column", "find", "replacement"]),
    optional: /*#__PURE__*/ Object.freeze(["regex", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "replaceMatches",
    title: "Replace matches",
    description: "Replace Find matches in chosen columns or one cell, keeping each column's type.",
    group: "Categorical / text",
    icon: "replace",
    required: /*#__PURE__*/ Object.freeze(["columns", "find", "replacement", "matchCase", "wholeCell", "spelling"]),
    optional: /*#__PURE__*/ Object.freeze(["row"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "boolean",
      "decimal",
      "date",
      "datetime"
    ]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "stripText",
    title: "Strip text",
    description: "Remove surrounding whitespace or selected characters.",
    group: "Categorical / text",
    icon: "whitespace",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "characters", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "splitText",
    title: "Split text",
    description: "Take one indexed part of delimiter-separated text.",
    group: "Categorical / text",
    icon: "split-horizontal",
    required: /*#__PURE__*/ Object.freeze(["column", "delimiter", "index", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "splitTextColumns",
    title: "Split text into columns",
    description:
      "Split text at a literal delimiter into 2 to 64 new columns, keeping the original; null and missing parts stay null, empty parts stay empty, and extra parts are ignored.",
    group: "Categorical / text",
    icon: "split-horizontal",
    required: /*#__PURE__*/ Object.freeze(["column", "delimiter", "newColumns"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "extractRegexGroup",
    title: "Extract regex group",
    description:
      "Retain the source and extract one capture group from the first leftmost match using Open Wrangler's portable regular-expression subset.",
    group: "Categorical / text",
    icon: "regex",
    required: /*#__PURE__*/ Object.freeze(["column", "pattern", "group", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "capitalizeText",
    title: "Capitalize",
    description: "Uppercase the first character and lowercase the rest.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "lowerText",
    title: "Lowercase",
    description: "Convert text to lowercase.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "upperText",
    title: "Uppercase",
    description: "Convert text to uppercase.",
    group: "Categorical / text",
    icon: "case-sensitive",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "denseRank",
    title: "Dense rank",
    description: "Give equal numeric values equal ranks with no gaps, preserving row order.",
    group: "Numeric / datetime",
    icon: "symbol-numeric",
    required: /*#__PURE__*/ Object.freeze(["column", "direction", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "minMaxScale",
    title: "Min-max scale",
    description: "Scale numeric values into the zero-to-one range.",
    group: "Numeric / datetime",
    icon: "graph",
    required: /*#__PURE__*/ Object.freeze(["column"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "roundNumber",
    title: "Round",
    description: "Round numeric values to a selected precision.",
    group: "Numeric / datetime",
    icon: "symbol-numeric",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["column", "columns", "decimals", "newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "floorNumber",
    title: "Floor",
    description: "Round numeric values downward.",
    group: "Numeric / datetime",
    icon: "arrow-down",
    required: /*#__PURE__*/ Object.freeze(["column"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "ceilNumber",
    title: "Ceiling",
    description: "Round numeric values upward.",
    group: "Numeric / datetime",
    icon: "arrow-up",
    required: /*#__PURE__*/ Object.freeze(["column"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "formatDatetime",
    title: "Format datetime",
    description: "Format parsed dates and datetimes with strftime syntax.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["column", "format"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "pivotLonger",
    title: "Pivot longer",
    description: "Turn selected columns into rows, with one column for their names and one for their values.",
    group: "Reshape",
    icon: "table",
    required: /*#__PURE__*/ Object.freeze(["columns", "labelColumn", "valueColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "pivotWider",
    title: "Pivot wider",
    description:
      "Turn one typed key column and one scalar value column into 2 to 64 explicitly declared outputs without aggregation.",
    group: "Reshape",
    icon: "table",
    required: /*#__PURE__*/ Object.freeze(["namesFrom", "valuesFrom", "outputs"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["namesFrom", "valuesFrom"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "lookupColumns",
    title: "Look up columns",
    description:
      "Add columns from a CSV, TSV, Parquet or JSON Lines file by matching key columns, keeping every row and its order.",
    group: "Reshape",
    icon: "link",
    required: /*#__PURE__*/ Object.freeze(["file", "keys", "columns"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "groupBy",
    title: "Group and aggregate",
    description: "Group by keys and calculate named aggregations.",
    group: "Aggregation",
    icon: "group-by-ref-type",
    required: /*#__PURE__*/ Object.freeze(["keys", "aggregations"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["keys"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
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
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "byExample",
    title: "Transform by example",
    description: "Find a transformation matching your example inputs and outputs.",
    group: "By example",
    icon: "sparkle",
    required: /*#__PURE__*/ Object.freeze(["sourceColumns", "newColumn", "examples"]),
    optional: /*#__PURE__*/ Object.freeze(["program", "warnings", "candidateCount"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["sourceColumns"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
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
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "customCode",
    title: "Custom code",
    description: "Run an engine-native step that assigns a dataframe to result.",
    group: "Custom",
    icon: "code",
    required: /*#__PURE__*/ Object.freeze(["code"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "sliceRows",
    title: "Slice rows",
    description: "Keep the first or last rows, or a deterministic seeded random sample with optional stratification.",
    group: "Rows / order",
    icon: "list-ordered",
    required: /*#__PURE__*/ Object.freeze(["mode"]),
    optional: /*#__PURE__*/ Object.freeze(["count", "percentage", "seed", "stratifyColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["stratifyColumn"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "combineColumns",
    title: "Combine columns",
    description: "Join 2 to 16 text columns into a new text column with explicit missing-value handling.",
    group: "Categorical / text",
    icon: "list-selection",
    required: /*#__PURE__*/ Object.freeze(["columns", "delimiter", "nullHandling", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["columns"]),
    columnTypes: /*#__PURE__*/ Object.freeze(["string"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "appendFile",
    title: "Append rows",
    description:
      "Stack rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, matching exact column names and widening compatible types.",
    group: "Rows / order",
    icon: "layers",
    required: /*#__PURE__*/ Object.freeze([]),
    optional: /*#__PURE__*/ Object.freeze(["file", "variable"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "joinTables",
    title: "Join tables",
    description:
      "Join rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, by matching typed keys with inner, left, right, full, semi, or anti joins.",
    group: "Reshape",
    icon: "git-compare",
    required: /*#__PURE__*/ Object.freeze(["joinType", "keys", "columns"]),
    optional: /*#__PURE__*/ Object.freeze(["file", "variable"]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "extractDatetimePart",
    title: "Extract datetime part",
    description:
      "Extract a calendar or clock integer component from date and datetime columns using ISO week and weekday rules.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["column", "part"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "truncateDatetime",
    title: "Truncate datetime",
    description: "Floor date and datetime columns to a calendar or clock boundary, with Monday-based weeks.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["column", "part"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "dateDiff",
    title: "Date difference",
    description: "Measure the elapsed difference between two date or datetime columns in days, hours, or seconds.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["startColumn", "endColumn", "unit", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze(["startColumn", "endColumn"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "dateAdd",
    title: "Add to date",
    description: "Shift date and datetime columns by a fixed calendar or clock interval with end-of-month clamping.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["column", "amount", "unit"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["date", "datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "convertTimezone",
    title: "Convert timezone",
    description: "Convert date and datetime instants to a target IANA timezone, interpreting naive values as UTC.",
    group: "Numeric / datetime",
    icon: "calendar",
    required: /*#__PURE__*/ Object.freeze(["column", "timezone"]),
    optional: /*#__PURE__*/ Object.freeze(["newColumn"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["datetime"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "windowFunction",
    title: "Window function",
    description:
      "Create a partitioned, ordered window calculation column with ranking, offsets, cumulative, rolling, change, and group-share functions.",
    group: "Aggregation",
    icon: "layers",
    required: /*#__PURE__*/ Object.freeze(["function", "partitionBy", "orderBy", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze(["column", "offset", "window"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze(["partitionBy"]),
    columnTypes: /*#__PURE__*/ Object.freeze([
      "string",
      "integer",
      "float",
      "decimal",
      "boolean",
      "datetime",
      "date",
      "duration"
    ]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "binColumn",
    title: "Bin values",
    description: "Group numeric values into equal-width, quartile, decile, or custom threshold bins.",
    group: "Numeric / datetime",
    icon: "list-ordered",
    required: /*#__PURE__*/ Object.freeze(["column", "method", "newColumn"]),
    optional: /*#__PURE__*/ Object.freeze(["binCount", "quantile", "thresholds"]),
    referenceFields: /*#__PURE__*/ Object.freeze(["column"]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
  }),
  /*#__PURE__*/ Object.freeze({
    kind: "sqlQuery",
    title: "SQL query",
    description:
      "Query the current dataframe as df, workspace files, or connection tables with read-only DuckDB or Polars SQL.",
    group: "Custom",
    icon: "database",
    required: /*#__PURE__*/ Object.freeze(["query"]),
    optional: /*#__PURE__*/ Object.freeze([]),
    referenceFields: /*#__PURE__*/ Object.freeze([]),
    referenceListFields: /*#__PURE__*/ Object.freeze([]),
    columnTypes: /*#__PURE__*/ Object.freeze([]) as readonly ColumnType[]
  })
]);

export const operationKinds = /*#__PURE__*/ Object.freeze([
  "sortRows",
  "filterRows",
  "dropMissingRows",
  "fillMissingValues",
  "dropDuplicates",
  "markDuplicates",
  "selectColumns",
  "dropColumns",
  "renameColumn",
  "cloneColumn",
  "extractStructFields",
  "explodeList",
  "castColumn",
  "formula",
  "conditionalColumn",
  "expression",
  "textLength",
  "oneHotEncode",
  "multiLabelBinarize",
  "findReplace",
  "replaceMatches",
  "stripText",
  "splitText",
  "splitTextColumns",
  "extractRegexGroup",
  "capitalizeText",
  "lowerText",
  "upperText",
  "denseRank",
  "minMaxScale",
  "roundNumber",
  "floorNumber",
  "ceilNumber",
  "formatDatetime",
  "pivotLonger",
  "pivotWider",
  "lookupColumns",
  "groupBy",
  "byExample",
  "customCode",
  "sliceRows",
  "combineColumns",
  "appendFile",
  "joinTables",
  "extractDatetimePart",
  "truncateDatetime",
  "dateDiff",
  "dateAdd",
  "convertTimezone",
  "windowFunction",
  "binColumn",
  "sqlQuery"
]) as readonly OperationKind[];
