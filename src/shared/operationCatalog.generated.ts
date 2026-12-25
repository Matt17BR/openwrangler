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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
  }),
  Object.freeze({
    kind: "extractStructFields",
    title: "Extract struct fields",
    description:
      "Append selected scalar fields from Polars or DuckDB Structs or flat native R records, retaining the parent and rows.",
    group: "Columns / types",
    icon: "symbol-field",
    required: Object.freeze(["column", "fields"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["struct"]) as readonly ColumnType[]
  }),
  Object.freeze({
    kind: "explodeList",
    title: "Explode list",
    description:
      "Expand a Polars List or homogeneous native R list column into rows while repeating the other columns.",
    group: "Rows / order",
    icon: "table",
    required: Object.freeze(["column"]),
    optional: Object.freeze([]),
    referenceFields: Object.freeze(["column"]),
    referenceListFields: Object.freeze([]),
    columnTypes: Object.freeze(["list"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["string"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["date", "datetime"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["datetime"]) as readonly ColumnType[]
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
    ]) as readonly ColumnType[]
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
    columnTypes: Object.freeze(["integer", "float", "decimal"]) as readonly ColumnType[]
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
    columnTypes: Object.freeze([]) as readonly ColumnType[]
  })
]);

export const operationKinds = Object.freeze(operationCatalog.map(({ kind }) => kind)) as readonly OperationKind[];
