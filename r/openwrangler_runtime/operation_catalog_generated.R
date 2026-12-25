# Generated from protocol/openwrangler.v5.schema.json. Do not edit.
openwrangler_r_operation_catalog_attach <- function(envir) {
  catalog <- list(
    "sortRows" = list(
      kind = "sortRows",
      title = "Sort rows",
      description = "Create a persistent multi-column ordering step.",
      group = "Rows / order",
      icon = "list-ordered",
      required = c("rules"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "rules" = list(name = "rules", required = TRUE, kind = "array", values = character(), minItems = 1L, uniqueItems = TRUE)
      )
    ),
    "filterRows" = list(
      kind = "filterRows",
      title = "Filter rows",
      description = "Commit the current viewing filters as an explicit step.",
      group = "Rows / order",
      icon = "filter",
      required = c("filterModel"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "filterModel" = list(name = "filterModel", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE)
      )
    ),
    "dropMissingRows" = list(
      kind = "dropMissingRows",
      title = "Drop missing rows",
      description = "Remove rows with missing values in selected columns.",
      group = "Rows / order",
      icon = "clear-all",
      required = character(),
      optional = c("columns", "how"),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), uniqueItems = TRUE),
        "how" = list(name = "how", required = FALSE, kind = "enum", values = c("any", "all"), uniqueItems = FALSE)
      )
    ),
    "fillMissingValues" = list(
      kind = "fillMissingValues",
      title = "Fill missing values",
      description = "Fill missing cells using an option available for the column type.",
      group = "Rows / order",
      icon = "symbol-null",
      required = c("replacement"),
      optional = c("column", "columns"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "replacement" = list(name = "replacement", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE)
      )
    ),
    "dropDuplicates" = list(
      kind = "dropDuplicates",
      title = "Drop duplicates",
      description = "Keep one row for each repeated value combination.",
      group = "Rows / order",
      icon = "copy",
      required = character(),
      optional = c("columns", "keep"),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE),
        "keep" = list(name = "keep", required = FALSE, kind = "enum", values = c("first", "last", "none"), uniqueItems = FALSE)
      )
    ),
    "markDuplicates" = list(
      kind = "markDuplicates",
      title = "Mark duplicates",
      description = "Flag every row whose selected values match another row.",
      group = "Rows / order",
      icon = "checklist",
      required = c("columns", "newColumn"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "selectColumns" = list(
      kind = "selectColumns",
      title = "Select columns",
      description = "Keep selected columns in the chosen order.",
      group = "Columns / types",
      icon = "checklist",
      required = c("columns"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE)
      )
    ),
    "dropColumns" = list(
      kind = "dropColumns",
      title = "Drop columns",
      description = "Remove selected columns from the result.",
      group = "Columns / types",
      icon = "trash",
      required = c("columns"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE)
      )
    ),
    "renameColumn" = list(
      kind = "renameColumn",
      title = "Rename column",
      description = "Change a column name without touching the source.",
      group = "Columns / types",
      icon = "edit",
      required = c("column", "newName"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newName" = list(name = "newName", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "cloneColumn" = list(
      kind = "cloneColumn",
      title = "Clone column",
      description = "Create a copy of a column under a new name.",
      group = "Columns / types",
      icon = "files",
      required = c("column", "newName"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newName" = list(name = "newName", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "extractStructFields" = list(
      kind = "extractStructFields",
      title = "Extract struct fields",
      description = "Append selected scalar fields from Polars or DuckDB Structs or flat native R records, retaining the parent and rows.",
      group = "Columns / types",
      icon = "symbol-field",
      required = c("column", "fields"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("struct"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "fields" = list(name = "fields", required = TRUE, kind = "array", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = FALSE)
      )
    ),
    "explodeList" = list(
      kind = "explodeList",
      title = "Explode list",
      description = "Expand a Polars List or homogeneous native R list column into rows while repeating the other columns.",
      group = "Rows / order",
      icon = "table",
      required = c("column"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("list"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE)
      )
    ),
    "castColumn" = list(
      kind = "castColumn",
      title = "Convert type",
      description = "Convert values to a supported deterministic type.",
      group = "Columns / types",
      icon = "symbol-field",
      required = c("dtype"),
      optional = c("column", "columns", "inputFormat"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = character(),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "dtype" = list(name = "dtype", required = TRUE, kind = "enum", values = c("string", "integer", "float", "boolean", "date", "datetime"), uniqueItems = FALSE),
        "inputFormat" = list(name = "inputFormat", required = FALSE, kind = "enum", values = c("DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"), uniqueItems = FALSE)
      )
    ),
    "formula" = list(
      kind = "formula",
      title = "Formula column",
      description = "Create a numeric column from 1 to 8 ordered arithmetic terms.",
      group = "Columns / types",
      icon = "symbol-operator",
      required = c("leftColumn", "newColumn"),
      optional = c("operator", "rightColumn", "value", "terms"),
      referenceFields = c("leftColumn", "rightColumn"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "leftColumn" = list(name = "leftColumn", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "operator" = list(name = "operator", required = FALSE, kind = "enum", values = c("add", "subtract", "multiply", "divide", "modulo", "power"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "rightColumn" = list(name = "rightColumn", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "value" = list(name = "value", required = FALSE, kind = "object", values = character(), uniqueItems = FALSE),
        "terms" = list(name = "terms", required = FALSE, kind = "array", values = character(), minItems = 1L, maxItems = 8L, uniqueItems = FALSE)
      )
    ),
    "conditionalColumn" = list(
      kind = "conditionalColumn",
      title = "Conditional column",
      description = "Create text labels or Boolean flags from one condition, with an explicit result for missing inputs.",
      group = "Columns / types",
      icon = "git-compare",
      required = c("column", "columnType", "predicate", "newColumn", "resultType", "trueValue", "falseValue", "missingValue"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columnType" = list(name = "columnType", required = TRUE, kind = "enum", values = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary", "list", "struct", "unknown"), uniqueItems = FALSE),
        "predicate" = list(name = "predicate", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "resultType" = list(name = "resultType", required = TRUE, kind = "enum", values = c("string", "boolean"), uniqueItems = FALSE),
        "trueValue" = list(name = "trueValue", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE),
        "falseValue" = list(name = "falseValue", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE),
        "missingValue" = list(name = "missingValue", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE)
      )
    ),
    "expression" = list(
      kind = "expression",
      title = "Expression column",
      description = "Build a typed arithmetic, function, or multi-branch CASE WHEN expression across columns.",
      group = "Columns / types",
      icon = "symbol-operator",
      required = c("newColumn", "resultType", "expression"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "resultType" = list(name = "resultType", required = TRUE, kind = "enum", values = c("float", "string", "boolean"), uniqueItems = FALSE),
        "expression" = list(name = "expression", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE)
      )
    ),
    "textLength" = list(
      kind = "textLength",
      title = "Text length",
      description = "Create a column containing character counts.",
      group = "Columns / types",
      icon = "symbol-numeric",
      required = c("column", "newColumn"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "oneHotEncode" = list(
      kind = "oneHotEncode",
      title = "One-hot encode",
      description = "Expand categorical columns into indicator columns.",
      group = "Categorical / text",
      icon = "symbol-enum",
      required = c("columns"),
      optional = c("prefixSeparator", "dropOriginal"),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE),
        "prefixSeparator" = list(name = "prefixSeparator", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE),
        "dropOriginal" = list(name = "dropOriginal", required = FALSE, kind = "boolean", values = character(), uniqueItems = FALSE)
      )
    ),
    "multiLabelBinarize" = list(
      kind = "multiLabelBinarize",
      title = "Multi-label binarize",
      description = "Expand delimiter-separated labels into indicators.",
      group = "Categorical / text",
      icon = "list-selection",
      required = c("column", "delimiter"),
      optional = c("prefix", "dropOriginal"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "delimiter" = list(name = "delimiter", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "prefix" = list(name = "prefix", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE),
        "dropOriginal" = list(name = "dropOriginal", required = FALSE, kind = "boolean", values = character(), uniqueItems = FALSE)
      )
    ),
    "findReplace" = list(
      kind = "findReplace",
      title = "Find and replace",
      description = "Replace literal text or regular-expression matches.",
      group = "Categorical / text",
      icon = "replace-all",
      required = c("column", "find", "replacement"),
      optional = c("regex", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "find" = list(name = "find", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE),
        "replacement" = list(name = "replacement", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE),
        "regex" = list(name = "regex", required = FALSE, kind = "boolean", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "replaceMatches" = list(
      kind = "replaceMatches",
      title = "Replace matches",
      description = "Replace Find matches in chosen columns or one cell, keeping each column's type.",
      group = "Categorical / text",
      icon = "replace",
      required = c("columns", "find", "replacement", "matchCase", "wholeCell", "spelling"),
      optional = c("row"),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = c("string", "integer", "float", "boolean", "decimal", "date", "datetime"),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE),
        "find" = list(name = "find", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L),
        "replacement" = list(name = "replacement", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, maxLength = 1024L),
        "matchCase" = list(name = "matchCase", required = TRUE, kind = "boolean", values = character(), uniqueItems = FALSE),
        "wholeCell" = list(name = "wholeCell", required = TRUE, kind = "boolean", values = character(), uniqueItems = FALSE),
        "spelling" = list(name = "spelling", required = TRUE, kind = "enum", values = c("portable", "python", "r"), uniqueItems = FALSE),
        "row" = list(name = "row", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 0)
      )
    ),
    "stripText" = list(
      kind = "stripText",
      title = "Strip text",
      description = "Remove surrounding whitespace or selected characters.",
      group = "Categorical / text",
      icon = "whitespace",
      required = character(),
      optional = c("column", "columns", "characters", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "characters" = list(name = "characters", required = FALSE, kind = "object", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "splitText" = list(
      kind = "splitText",
      title = "Split text",
      description = "Take one indexed part of delimiter-separated text.",
      group = "Categorical / text",
      icon = "split-horizontal",
      required = c("column", "delimiter", "index", "newColumn"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "delimiter" = list(name = "delimiter", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "index" = list(name = "index", required = TRUE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 0),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "splitTextColumns" = list(
      kind = "splitTextColumns",
      title = "Split text into columns",
      description = "Split text at a literal delimiter into 2 to 64 new columns, keeping the original; null and missing parts stay null, empty parts stay empty, and extra parts are ignored.",
      group = "Categorical / text",
      icon = "split-horizontal",
      required = c("column", "delimiter", "newColumns"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "delimiter" = list(name = "delimiter", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "newColumns" = list(name = "newColumns", required = TRUE, kind = "array", values = character(), minItems = 2L, maxItems = 64L, uniqueItems = TRUE)
      )
    ),
    "extractRegexGroup" = list(
      kind = "extractRegexGroup",
      title = "Extract regex group",
      description = "Retain the source and extract one capture group from the first leftmost match using Open Wrangler's portable regular-expression subset.",
      group = "Categorical / text",
      icon = "regex",
      required = c("column", "pattern", "group", "newColumn"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "pattern" = list(name = "pattern", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 4096L),
        "group" = list(name = "group", required = TRUE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 0, maximum = 9),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L)
      )
    ),
    "capitalizeText" = list(
      kind = "capitalizeText",
      title = "Capitalize",
      description = "Uppercase the first character and lowercase the rest.",
      group = "Categorical / text",
      icon = "case-sensitive",
      required = character(),
      optional = c("column", "columns", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "lowerText" = list(
      kind = "lowerText",
      title = "Lowercase",
      description = "Convert text to lowercase.",
      group = "Categorical / text",
      icon = "case-sensitive",
      required = character(),
      optional = c("column", "columns", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "upperText" = list(
      kind = "upperText",
      title = "Uppercase",
      description = "Convert text to uppercase.",
      group = "Categorical / text",
      icon = "case-sensitive",
      required = character(),
      optional = c("column", "columns", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = c("string"),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "denseRank" = list(
      kind = "denseRank",
      title = "Dense rank",
      description = "Give equal numeric values equal ranks with no gaps, preserving row order.",
      group = "Numeric / datetime",
      icon = "symbol-numeric",
      required = c("column", "direction", "newColumn"),
      optional = character(),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "direction" = list(name = "direction", required = TRUE, kind = "enum", values = c("asc", "desc"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "minMaxScale" = list(
      kind = "minMaxScale",
      title = "Min-max scale",
      description = "Scale numeric values into the zero-to-one range.",
      group = "Numeric / datetime",
      icon = "graph",
      required = c("column"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "roundNumber" = list(
      kind = "roundNumber",
      title = "Round",
      description = "Round numeric values to a selected precision.",
      group = "Numeric / datetime",
      icon = "symbol-numeric",
      required = character(),
      optional = c("column", "columns", "decimals", "newColumn"),
      referenceFields = c("column"),
      referenceListFields = c("columns"),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "columns" = list(name = "columns", required = FALSE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = TRUE),
        "decimals" = list(name = "decimals", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "floorNumber" = list(
      kind = "floorNumber",
      title = "Floor",
      description = "Round numeric values downward.",
      group = "Numeric / datetime",
      icon = "arrow-down",
      required = c("column"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "ceilNumber" = list(
      kind = "ceilNumber",
      title = "Ceiling",
      description = "Round numeric values upward.",
      group = "Numeric / datetime",
      icon = "arrow-up",
      required = c("column"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "formatDatetime" = list(
      kind = "formatDatetime",
      title = "Format datetime",
      description = "Format parsed dates and datetimes with strftime syntax.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("column", "format"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("date", "datetime"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "format" = list(name = "format", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "pivotLonger" = list(
      kind = "pivotLonger",
      title = "Pivot longer",
      description = "Turn selected columns into rows, with one column for their names and one for their values.",
      group = "Reshape",
      icon = "table",
      required = c("columns", "labelColumn", "valueColumn"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 2L, maxItems = 64L, uniqueItems = TRUE),
        "labelColumn" = list(name = "labelColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L),
        "valueColumn" = list(name = "valueColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L)
      )
    ),
    "pivotWider" = list(
      kind = "pivotWider",
      title = "Pivot wider",
      description = "Turn one typed key column and one scalar value column into 2 to 64 explicitly declared outputs without aggregation.",
      group = "Reshape",
      icon = "table",
      required = c("namesFrom", "valuesFrom", "outputs"),
      optional = character(),
      referenceFields = c("namesFrom", "valuesFrom"),
      referenceListFields = character(),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
      parameterSpecs = list(
        "namesFrom" = list(name = "namesFrom", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "valuesFrom" = list(name = "valuesFrom", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "outputs" = list(name = "outputs", required = TRUE, kind = "array", values = character(), minItems = 2L, maxItems = 64L, uniqueItems = FALSE)
      )
    ),
    "lookupColumns" = list(
      kind = "lookupColumns",
      title = "Look up columns",
      description = "Add columns from a CSV, TSV, Parquet or JSON Lines file by matching key columns, keeping every row and its order.",
      group = "Reshape",
      icon = "link",
      required = c("file", "keys", "columns"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "file" = list(name = "file", required = TRUE, kind = "object", values = character(), uniqueItems = FALSE),
        "keys" = list(name = "keys", required = TRUE, kind = "array", values = character(), minItems = 1L, maxItems = 8L, uniqueItems = FALSE),
        "columns" = list(name = "columns", required = TRUE, kind = "array", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = FALSE)
      )
    ),
    "groupBy" = list(
      kind = "groupBy",
      title = "Group and aggregate",
      description = "Group by keys and calculate named aggregations.",
      group = "Aggregation",
      icon = "group-by-ref-type",
      required = c("keys", "aggregations"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("keys"),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
      parameterSpecs = list(
        "keys" = list(name = "keys", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, uniqueItems = TRUE),
        "aggregations" = list(name = "aggregations", required = TRUE, kind = "array", values = character(), minItems = 1L, uniqueItems = FALSE)
      )
    ),
    "byExample" = list(
      kind = "byExample",
      title = "Transform by example",
      description = "Find a transformation matching your example inputs and outputs.",
      group = "By example",
      icon = "sparkle",
      required = c("sourceColumns", "newColumn", "examples"),
      optional = c("program", "warnings", "candidateCount"),
      referenceFields = character(),
      referenceListFields = c("sourceColumns"),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
      parameterSpecs = list(
        "sourceColumns" = list(name = "sourceColumns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 1L, maxItems = 16L, uniqueItems = TRUE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "examples" = list(name = "examples", required = TRUE, kind = "array", values = character(), minItems = 2L, maxItems = 64L, uniqueItems = FALSE),
        "program" = list(name = "program", required = FALSE, kind = "object", values = character(), uniqueItems = FALSE),
        "warnings" = list(name = "warnings", required = FALSE, kind = "array", values = character(), maxItems = 64L, uniqueItems = FALSE),
        "candidateCount" = list(name = "candidateCount", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 1)
      )
    ),
    "customCode" = list(
      kind = "customCode",
      title = "Custom code",
      description = "Run an engine-native step that assigns a dataframe to result.",
      group = "Custom",
      icon = "code",
      required = c("code"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "code" = list(name = "code", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 65536L)
      )
    ),
    "sliceRows" = list(
      kind = "sliceRows",
      title = "Slice rows",
      description = "Keep the first or last rows, or a deterministic seeded random sample with optional stratification.",
      group = "Rows / order",
      icon = "list-ordered",
      required = c("mode"),
      optional = c("count", "percentage", "seed", "stratifyColumn"),
      referenceFields = c("stratifyColumn"),
      referenceListFields = character(),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
      parameterSpecs = list(
        "mode" = list(name = "mode", required = TRUE, kind = "enum", values = c("first", "last", "random"), uniqueItems = FALSE),
        "count" = list(name = "count", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 0, maximum = 9007199254740991),
        "percentage" = list(name = "percentage", required = FALSE, kind = "number", values = character(), uniqueItems = FALSE, maximum = 100),
        "seed" = list(name = "seed", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 0, maximum = 2147483647),
        "stratifyColumn" = list(name = "stratifyColumn", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE)
      )
    ),
    "combineColumns" = list(
      kind = "combineColumns",
      title = "Combine columns",
      description = "Join 2 to 16 text columns into a new text column with explicit missing-value handling.",
      group = "Categorical / text",
      icon = "list-selection",
      required = c("columns", "delimiter", "nullHandling", "newColumn"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = c("columns"),
      columnTypes = c("string"),
      parameterSpecs = list(
        "columns" = list(name = "columns", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 2L, maxItems = 16L, uniqueItems = TRUE),
        "delimiter" = list(name = "delimiter", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "nullHandling" = list(name = "nullHandling", required = TRUE, kind = "enum", values = c("skipNulls", "propagateNull", "emptyString"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "appendFile" = list(
      kind = "appendFile",
      title = "Append rows",
      description = "Stack rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, matching exact column names and widening compatible types.",
      group = "Rows / order",
      icon = "layers",
      required = character(),
      optional = c("file", "variable"),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "file" = list(name = "file", required = FALSE, kind = "object", values = character(), uniqueItems = FALSE),
        "variable" = list(name = "variable", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L)
      )
    ),
    "joinTables" = list(
      kind = "joinTables",
      title = "Join tables",
      description = "Join rows from a CSV, TSV, Parquet, or JSON Lines file, or another live dataframe, by matching typed keys with inner, left, right, full, semi, or anti joins.",
      group = "Reshape",
      icon = "git-compare",
      required = c("joinType", "keys", "columns"),
      optional = c("file", "variable"),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "joinType" = list(name = "joinType", required = TRUE, kind = "enum", values = c("inner", "left", "right", "full", "semi", "anti"), uniqueItems = FALSE),
        "file" = list(name = "file", required = FALSE, kind = "object", values = character(), uniqueItems = FALSE),
        "variable" = list(name = "variable", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 1024L),
        "keys" = list(name = "keys", required = TRUE, kind = "array", values = character(), minItems = 1L, maxItems = 8L, uniqueItems = FALSE),
        "columns" = list(name = "columns", required = TRUE, kind = "array", values = character(), maxItems = 64L, uniqueItems = FALSE)
      )
    ),
    "extractDatetimePart" = list(
      kind = "extractDatetimePart",
      title = "Extract datetime part",
      description = "Extract a calendar or clock integer component from date and datetime columns using ISO week and weekday rules.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("column", "part"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("date", "datetime"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "part" = list(name = "part", required = TRUE, kind = "enum", values = c("year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "truncateDatetime" = list(
      kind = "truncateDatetime",
      title = "Truncate datetime",
      description = "Floor date and datetime columns to a calendar or clock boundary, with Monday-based weeks.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("column", "part"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("date", "datetime"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "part" = list(name = "part", required = TRUE, kind = "enum", values = c("year", "month", "week", "day", "hour", "minute"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "dateDiff" = list(
      kind = "dateDiff",
      title = "Date difference",
      description = "Measure the elapsed difference between two date or datetime columns in days, hours, or seconds.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("startColumn", "endColumn", "unit", "newColumn"),
      optional = character(),
      referenceFields = c("startColumn", "endColumn"),
      referenceListFields = character(),
      columnTypes = c("date", "datetime"),
      parameterSpecs = list(
        "startColumn" = list(name = "startColumn", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "endColumn" = list(name = "endColumn", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "unit" = list(name = "unit", required = TRUE, kind = "enum", values = c("day", "hour", "second"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "dateAdd" = list(
      kind = "dateAdd",
      title = "Add to date",
      description = "Shift date and datetime columns by a fixed calendar or clock interval with end-of-month clamping.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("column", "amount", "unit"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("date", "datetime"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "amount" = list(name = "amount", required = TRUE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = -1000000, maximum = 1000000),
        "unit" = list(name = "unit", required = TRUE, kind = "enum", values = c("year", "quarter", "month", "week", "day", "hour", "minute", "second"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "convertTimezone" = list(
      kind = "convertTimezone",
      title = "Convert timezone",
      description = "Convert date and datetime instants to a target IANA timezone, interpreting naive values as UTC.",
      group = "Numeric / datetime",
      icon = "calendar",
      required = c("column", "timezone"),
      optional = c("newColumn"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("datetime"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "timezone" = list(name = "timezone", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 255L),
        "newColumn" = list(name = "newColumn", required = FALSE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "windowFunction" = list(
      kind = "windowFunction",
      title = "Window function",
      description = "Create a partitioned, ordered window calculation column with ranking, offsets, cumulative, rolling, change, and group-share functions.",
      group = "Aggregation",
      icon = "layers",
      required = c("function", "partitionBy", "orderBy", "newColumn"),
      optional = c("column", "offset", "window"),
      referenceFields = c("column"),
      referenceListFields = c("partitionBy"),
      columnTypes = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
      parameterSpecs = list(
        "function" = list(name = "function", required = TRUE, kind = "enum", values = c("row_number", "rank", "dense_rank", "lag", "lead", "cumsum", "cummean", "cummin", "cummax", "rolling_mean", "rolling_sum", "pct_change", "percent_of_group"), uniqueItems = FALSE),
        "partitionBy" = list(name = "partitionBy", required = TRUE, kind = "columnReferenceList", values = character(), minItems = 0L, maxItems = 8L, uniqueItems = TRUE),
        "orderBy" = list(name = "orderBy", required = TRUE, kind = "array", values = character(), minItems = 0L, maxItems = 8L, uniqueItems = TRUE),
        "column" = list(name = "column", required = FALSE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "offset" = list(name = "offset", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 1, maximum = 1000000),
        "window" = list(name = "window", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 1, maximum = 1000000),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L)
      )
    ),
    "binColumn" = list(
      kind = "binColumn",
      title = "Bin values",
      description = "Group numeric values into equal-width, quartile, decile, or custom threshold bins.",
      group = "Numeric / datetime",
      icon = "list-ordered",
      required = c("column", "method", "newColumn"),
      optional = c("binCount", "quantile", "thresholds"),
      referenceFields = c("column"),
      referenceListFields = character(),
      columnTypes = c("integer", "float", "decimal"),
      parameterSpecs = list(
        "column" = list(name = "column", required = TRUE, kind = "columnReference", values = character(), uniqueItems = FALSE),
        "method" = list(name = "method", required = TRUE, kind = "enum", values = c("equalWidth", "quantile", "custom"), uniqueItems = FALSE),
        "newColumn" = list(name = "newColumn", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L),
        "binCount" = list(name = "binCount", required = FALSE, kind = "integer", values = character(), uniqueItems = FALSE, minimum = 2, maximum = 64),
        "quantile" = list(name = "quantile", required = FALSE, kind = "enum", values = c("quartiles", "deciles"), uniqueItems = FALSE),
        "thresholds" = list(name = "thresholds", required = FALSE, kind = "array", values = character(), minItems = 1L, maxItems = 64L, uniqueItems = FALSE)
      )
    ),
    "sqlQuery" = list(
      kind = "sqlQuery",
      title = "SQL query",
      description = "Query the current dataframe as df, workspace files, or connection tables with read-only DuckDB or Polars SQL.",
      group = "Custom",
      icon = "database",
      required = c("query"),
      optional = character(),
      referenceFields = character(),
      referenceListFields = character(),
      columnTypes = character(),
      parameterSpecs = list(
        "query" = list(name = "query", required = TRUE, kind = "string", values = character(), uniqueItems = FALSE, minLength = 1L, maxLength = 65536L)
      )
    )
  )
  envir$openwrangler_operation_catalog <- catalog
  envir$openwrangler_operation_kinds <- names(catalog)
  envir$openwrangler_formula_operators <- c("add", "subtract", "multiply", "divide", "modulo", "power")
  envir$openwrangler_predicate_operators <- c("equals", "notEquals", "contains", "startsWith", "endsWith", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull", "isNaN", "isNotNaN")
  envir$openwrangler_aggregation_operators <- c("sum", "mean", "min", "max", "median", "count", "nUnique", "first", "last")
  envir$openwrangler_operation_column_types <- list(
    "extractStructFields" = c("struct"),
    "explodeList" = c("list"),
    "formula" = c("integer", "float", "decimal"),
    "textLength" = c("string"),
    "oneHotEncode" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "multiLabelBinarize" = c("string"),
    "findReplace" = c("string"),
    "replaceMatches" = c("string", "integer", "float", "boolean", "decimal", "date", "datetime"),
    "stripText" = c("string"),
    "splitText" = c("string"),
    "splitTextColumns" = c("string"),
    "extractRegexGroup" = c("string"),
    "capitalizeText" = c("string"),
    "lowerText" = c("string"),
    "upperText" = c("string"),
    "denseRank" = c("integer", "float", "decimal"),
    "minMaxScale" = c("integer", "float", "decimal"),
    "roundNumber" = c("integer", "float", "decimal"),
    "floorNumber" = c("integer", "float", "decimal"),
    "ceilNumber" = c("integer", "float", "decimal"),
    "formatDatetime" = c("date", "datetime"),
    "pivotLonger" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "pivotWider" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "groupBy" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "byExample" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "sliceRows" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "combineColumns" = c("string"),
    "extractDatetimePart" = c("date", "datetime"),
    "truncateDatetime" = c("date", "datetime"),
    "dateDiff" = c("date", "datetime"),
    "dateAdd" = c("date", "datetime"),
    "convertTimezone" = c("datetime"),
    "windowFunction" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "binColumn" = c("integer", "float", "decimal")
  )
  envir$openwrangler_aggregation_column_types <- list(
    "sum" = c("integer", "float", "decimal"),
    "mean" = c("integer", "float", "decimal"),
    "median" = c("integer", "float", "decimal"),
    "min" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "max" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"),
    "count" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "nUnique" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "first" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary"),
    "last" = c("string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration", "binary")
  )
  invisible(catalog)
}
