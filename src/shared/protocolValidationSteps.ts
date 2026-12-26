import type {
  ColumnReference,
  FilterModel,
  LookupFile,
  TransformColumnFilter,
  TransformSortRule,
  TransformStep,
  TypedSelectionToken
} from "./protocol.generated";
import { MAX_FORMULA_TERMS, isFormulaLiteral } from "./formulaLiteral";
import {
  aggregationOperators,
  formulaOperators,
  operationCatalog,
  predicateOperators,
  type OperationCatalogItem
} from "./operationCatalog.generated";
import { MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES } from "./protocolLimits.generated";
import {
  MAX_PIVOT_LONGER_COLUMNS,
  MIN_PIVOT_LONGER_COLUMNS,
  portablePivotLongerNameKey,
  validatePivotLongerOutputName
} from "./pivotLonger";
import {
  MAX_PIVOT_WIDER_OUTPUTS,
  MIN_PIVOT_WIDER_OUTPUTS,
  pivotWiderKeyValue,
  portablePivotWiderNameKey,
  validatePivotWiderOutputName
} from "./pivotWider";
import { portableRegexContract, validatePortableRegexOutputName } from "./portableRegex";
import { isFindQuery, isFindReplacement } from "./find";
import { hasAtMostViewValueTextCodePoints } from "./viewValueLimits";
import { isLookupFilePath, LOOKUP_FILE_FORMATS, MAX_LOOKUP_KEYS, MAX_LOOKUP_OUTPUTS } from "./lookupColumns";
import { isRecord } from "./runtimeGuards";
import { sqlQueryError } from "./sqlQuery";
import { expressionParamsError } from "./expressionAst";
import { hasExclusiveColumnSelection, hasSingleOutputTarget, operationColumnReferences } from "./operationColumnParams";
import { isTypedSelectionToken } from "./protocolValidationGrid";
import {
  COLUMN_TYPES,
  exactRecord,
  hasAtMostStrictUtf8Bytes,
  isArrayOf,
  isBoolean,
  isBoundedViewValue,
  isByExampleSafeInteger,
  isColumnReference,
  isEnumMember,
  isExtractStructFieldName,
  isFiniteNumber,
  isInteger,
  isNonEmptyString,
  isNonEmptyTrimmedString,
  isNonNegativeByExampleSafeInteger,
  isNonNegativeInteger,
  isNonNegativeSafeInteger,
  isOneOf,
  isPositiveByExampleSafeInteger,
  isPositiveInteger,
  isSafeJsonNumber,
  isString,
  isUniqueColumnReferenceArray,
  isUniqueNonEmptyStringArray,
  optional,
  strictUtf8ByteLength,
  type UnknownRecord
} from "./protocolValidationPrimitives";

const OPERATION_DEFINITIONS: ReadonlyMap<string, OperationCatalogItem> = new Map(
  operationCatalog.map((definition) => [definition.kind, definition])
);
const PREDICATE_OPERATORS = new Set(predicateOperators);
const WINDOW_FUNCTIONS = [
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
] as const;
const CAST_DTYPES = new Set(["string", "integer", "float", "boolean", "date", "datetime"]);
const FORMULA_OPERATORS = new Set(formulaOperators);
const AGGREGATIONS = new Set(aggregationOperators);
const MAX_BY_EXAMPLE_SOURCE_COLUMNS = 16;
const MAX_BY_EXAMPLE_EXAMPLES = 64;
const MAX_BY_EXAMPLE_PROGRAM_NODES = 256;
const MAX_BY_EXAMPLE_PROGRAM_DEPTH = 64;
const MAX_BY_EXAMPLE_CONCAT_PARTS = 64;
const MAX_BY_EXAMPLE_WARNINGS = 64;
const MAX_BY_EXAMPLE_STRING_UTF8_BYTES = 8 * 1024;
const MAX_BY_EXAMPLE_TEXT_UTF8_BYTES = 64 * 1024;

export function isFilterModel(value: unknown): value is FilterModel {
  const candidate = exactRecord(value, ["filters", "sort"], ["logic"]);
  return (
    candidate !== undefined &&
    optional(candidate, "logic", (logic) => isOneOf(logic, ["and", "or"])) &&
    isArrayOf(candidate.filters, isColumnFilter) &&
    isUniqueViewSortRuleArray(candidate.sort)
  );
}

function isColumnFilter(value: unknown): boolean {
  const candidate = exactRecord(value, ["column", "type", "predicates"], ["logic", "valueFilter"]);
  return (
    candidate !== undefined &&
    isNonEmptyString(candidate.column) &&
    isEnumMember(candidate.type, COLUMN_TYPES) &&
    optional(candidate, "logic", (logic) => isOneOf(logic, ["and", "or"])) &&
    optional(candidate, "valueFilter", isValueFilter) &&
    isArrayOf(candidate.predicates, isPredicateFilter)
  );
}

function isValueFilter(value: unknown): boolean {
  const candidate = exactRecord(value, ["kind", "selectedValues", "includeNulls", "includeNaN"], ["search"]);
  return (
    candidate !== undefined &&
    candidate.kind === "values" &&
    isArrayOf(candidate.selectedValues, isBoundedViewValue) &&
    isBoolean(candidate.includeNulls) &&
    isBoolean(candidate.includeNaN) &&
    optional(candidate, "search", isString)
  );
}

function isPredicateFilter(value: unknown): boolean {
  const candidate = exactRecord(value, ["kind", "operator"], ["value", "secondValue"]);
  if (
    candidate === undefined ||
    candidate.kind !== "predicate" ||
    !isEnumMember(candidate.operator, PREDICATE_OPERATORS)
  ) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(candidate, "value") && !isBoundedViewValue(candidate.value)) return false;
  if (Object.prototype.hasOwnProperty.call(candidate, "secondValue") && !isBoundedViewValue(candidate.secondValue))
    return false;
  const nullary = new Set(["isNull", "isNotNull", "isNaN", "isNotNaN"]);
  if (!nullary.has(candidate.operator) && !Object.prototype.hasOwnProperty.call(candidate, "value")) return false;
  return candidate.operator !== "between" || Object.prototype.hasOwnProperty.call(candidate, "secondValue");
}

function isSortRule(value: unknown): value is FilterModel["sort"][number] {
  const candidate = exactRecord(value, ["column", "direction", "nulls"]);
  return (
    candidate !== undefined &&
    isNonEmptyString(candidate.column) &&
    isOneOf(candidate.direction, ["asc", "desc"]) &&
    isOneOf(candidate.nulls, ["first", "last"])
  );
}

function isUniqueViewSortRuleArray(value: unknown): value is FilterModel["sort"] {
  if (!Array.isArray(value) || !value.every(isSortRule)) return false;
  return new Set(value.map((rule) => rule.column)).size === value.length;
}

function isTransformSortRule(value: unknown): value is TransformSortRule {
  const candidate = exactRecord(value, ["column", "direction", "nulls"]);
  return (
    candidate !== undefined &&
    isColumnReference(candidate.column) &&
    isOneOf(candidate.direction, ["asc", "desc"]) &&
    isOneOf(candidate.nulls, ["first", "last"])
  );
}

function isTransformColumnFilter(value: unknown): value is TransformColumnFilter {
  const candidate = exactRecord(value, ["column", "type", "predicates"], ["logic", "valueFilter"]);
  return (
    candidate !== undefined &&
    isColumnReference(candidate.column) &&
    isEnumMember(candidate.type, COLUMN_TYPES) &&
    optional(candidate, "logic", (logic) => isOneOf(logic, ["and", "or"])) &&
    optional(candidate, "valueFilter", isValueFilter) &&
    isArrayOf(candidate.predicates, isPredicateFilter)
  );
}

function hasUniqueReferencedColumnIds(values: readonly { column: ColumnReference }[]): boolean {
  return new Set(values.map((value) => value.column.id)).size === values.length;
}

function isUniqueTransformSortRuleArray(value: unknown, allowEmpty: boolean): value is TransformSortRule[] {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.every(isTransformSortRule) &&
    hasUniqueReferencedColumnIds(value)
  );
}

function isUniqueTransformColumnFilterArray(value: unknown): value is TransformColumnFilter[] {
  return Array.isArray(value) && value.every(isTransformColumnFilter) && hasUniqueReferencedColumnIds(value);
}

function isTransformFilterModel(value: unknown): boolean {
  const candidate = exactRecord(value, ["filters", "sort"], ["logic"]);
  return (
    candidate !== undefined &&
    optional(candidate, "logic", (logic) => isOneOf(logic, ["and", "or"])) &&
    isUniqueTransformColumnFilterArray(candidate.filters) &&
    isUniqueTransformSortRuleArray(candidate.sort, true)
  );
}

const FILL_INTEGER_TEXT = /^-?(?:0|[1-9][0-9]*)$/u;
const FILL_NUMBER_TEXT = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/u;
const FILL_DATE_TEXT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
const FILL_DATETIME_TEXT =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?$/u;
const MAX_FILL_INTEGER = 10n ** 38n - 1n;
const MAX_FILL_FALLBACK_COLUMNS = 64;
const MAX_FILL_DIRECTIONAL_GAP = 1_000_000;

function isFillMissingReplacement(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === "median" || value.kind === "mean" || value.kind === "mostFrequent") {
    return exactRecord(value, ["kind"]) !== undefined;
  }
  if (value.kind === "fallbackColumns") {
    const decoded = exactRecord(value, ["kind", "columns"]);
    return (
      decoded !== undefined &&
      Array.isArray(decoded.columns) &&
      decoded.columns.length <= MAX_FILL_FALLBACK_COLUMNS &&
      isUniqueColumnReferenceArray(decoded.columns, false)
    );
  }
  if (value.kind === "directional") {
    const decoded = exactRecord(value, ["kind", "direction", "orderBy"], ["maxGap"]);
    return (
      decoded !== undefined &&
      isOneOf(decoded.direction, ["forward", "backward"]) &&
      isUniqueTransformSortRuleArray(decoded.orderBy, false) &&
      optional(decoded, "maxGap", (maxGap) => isPositiveInteger(maxGap) && maxGap <= MAX_FILL_DIRECTIONAL_GAP)
    );
  }
  if (value.kind === "groupedStatistic") {
    const decoded = exactRecord(value, ["kind", "statistic", "keys"]);
    return (
      decoded !== undefined &&
      isOneOf(decoded.statistic, ["median", "mean", "mostFrequent"]) &&
      isUniqueColumnReferenceArray(decoded.keys, false)
    );
  }
  if (value.kind === "linearInterpolation") {
    const decoded = exactRecord(value, ["kind", "coordinate"], ["maxGap"]);
    return (
      decoded !== undefined &&
      isColumnReference(decoded.coordinate) &&
      optional(decoded, "maxGap", (maxGap) => isPositiveInteger(maxGap) && maxGap <= MAX_FILL_DIRECTIONAL_GAP)
    );
  }
  const decoded = exactRecord(value, ["kind", "value"]);
  if (decoded === undefined) return false;
  switch (decoded.kind) {
    case "string":
      return isString(decoded.value) && hasAtMostViewValueTextCodePoints(decoded.value);
    case "boolean":
      return isBoolean(decoded.value);
    case "integer": {
      if (!isString(decoded.value) || decoded.value.length > 40 || !FILL_INTEGER_TEXT.test(decoded.value)) return false;
      try {
        const parsed = BigInt(decoded.value);
        return parsed >= -MAX_FILL_INTEGER && parsed <= MAX_FILL_INTEGER;
      } catch {
        return false;
      }
    }
    case "float":
      return (
        isString(decoded.value) &&
        decoded.value.length <= 64 &&
        FILL_NUMBER_TEXT.test(decoded.value) &&
        Number.isFinite(Number(decoded.value))
      );
    case "decimal":
      return isPortableFillDecimal(decoded.value);
    case "date":
      return isString(decoded.value) && FILL_DATE_TEXT.test(decoded.value) && isValidFillDate(decoded.value);
    case "datetime":
      return (
        isString(decoded.value) &&
        decoded.value.length <= 64 &&
        FILL_DATETIME_TEXT.test(decoded.value) &&
        isValidFillDatetime(decoded.value)
      );
    default:
      return false;
  }
}

function isPortableFillDecimal(value: unknown): boolean {
  if (!isString(value) || value.length > 128 || !FILL_NUMBER_TEXT.test(value)) return false;
  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  const [coefficient, exponentText] = unsigned.toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const digits = `${whole}${fraction}`.replace(/^0+/u, "");
  if (digits.length === 0) return true;
  if (digits.length > 38) return false;
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  if (!Number.isSafeInteger(exponent)) return false;
  const adjusted =
    whole.replace(/^0+/u, "").length > 0
      ? whole.replace(/^0+/u, "").length - 1 + exponent
      : -fraction.search(/[1-9]/u) - 1 + exponent;
  return adjusted >= -38 && adjusted <= 37;
}

function isValidFillDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

function isValidFillDatetime(value: string): boolean {
  if (!isValidFillDate(value.slice(0, 10))) return false;
  const time = value.slice(11);
  const match = time.match(
    /^([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]{1,6})?)?(?:Z|([+-])([0-9]{2}):?([0-9]{2}))?$/u
  );
  if (!match) return false;
  const [, hours, minutes, seconds = "0", , offsetHours = "0", offsetMinutes = "0"] = match;
  return (
    Number(hours) <= 23 &&
    Number(minutes) <= 59 &&
    Number(seconds) <= 59 &&
    Number(offsetHours) <= 23 &&
    Number(offsetMinutes) <= 59
  );
}

export function isTransformStep(value: unknown): value is TransformStep {
  const candidate = exactRecord(value, ["id", "kind", "params"]);
  if (candidate === undefined || !isNonEmptyString(candidate.id) || !isString(candidate.kind)) return false;
  const definition = OPERATION_DEFINITIONS.get(candidate.kind);
  if (definition === undefined) return false;
  const params = exactRecord(candidate.params, definition.required, definition.optional);
  if (params === undefined) return false;

  switch (candidate.kind) {
    case "sortRows":
      return isUniqueTransformSortRuleArray(params.rules, false);
    case "filterRows":
      return isTransformFilterModel(params.filterModel);
    case "dropMissingRows": {
      return (
        optional(params, "columns", (columns) => isUniqueColumnReferenceArray(columns, true)) &&
        optional(params, "how", (how) => isOneOf(how, ["any", "all"]))
      );
    }
    case "fillMissingValues": {
      if (!isBulkColumnSelection(params) || !isFillMissingReplacement(params.replacement)) {
        return false;
      }
      const targetColumnIds = new Set(operationColumnReferences(params).map((reference) => reference.id));
      const replacement = params.replacement as import("./protocol").FillMissingReplacement;
      if (
        replacement.kind === "fallbackColumns" &&
        replacement.columns.some((reference) => targetColumnIds.has(reference.id))
      ) {
        return false;
      }
      if (
        replacement.kind === "groupedStatistic" &&
        replacement.keys.some((reference) => targetColumnIds.has(reference.id))
      ) {
        return false;
      }
      if (replacement.kind === "linearInterpolation" && targetColumnIds.has(replacement.coordinate.id)) {
        return false;
      }
      return !(
        replacement.kind === "directional" && replacement.orderBy.some((rule) => targetColumnIds.has(rule.column.id))
      );
    }
    case "dropDuplicates": {
      return (
        optional(params, "columns", (columns) => isUniqueColumnReferenceArray(columns, false)) &&
        optional(params, "keep", (keep) => isOneOf(keep, ["first", "last", "none"]))
      );
    }
    case "markDuplicates":
      return isUniqueColumnReferenceArray(params.columns, false) && isNonEmptyString(params.newColumn);
    case "selectColumns":
    case "dropColumns":
      return isUniqueColumnReferenceArray(params.columns, false);
    case "renameColumn":
    case "cloneColumn":
      return isColumnReference(params.column) && isNonEmptyString(params.newName);
    case "explodeList":
      return isColumnReference(params.column);
    case "extractStructFields": {
      if (
        !isColumnReference(params.column) ||
        !Array.isArray(params.fields) ||
        params.fields.length < 1 ||
        params.fields.length > 64
      )
        return false;
      const fields = new Set<string>();
      const outputs = new Set<string>();
      for (const value of params.fields) {
        const field = exactRecord(value, ["field", "newColumn"]);
        if (!field || !isExtractStructFieldName(field.field) || !isExtractStructFieldName(field.newColumn))
          return false;
        if (fields.has(field.field) || outputs.has(field.newColumn)) return false;
        fields.add(field.field);
        outputs.add(field.newColumn);
      }
      return true;
    }
    case "castColumn":
      return (
        isBulkColumnSelection(params) &&
        isEnumMember(params.dtype, CAST_DTYPES) &&
        optional(
          params,
          "inputFormat",
          (format) => params.dtype === "datetime" && isOneOf(format, ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"])
        )
      );
    case "formula": {
      if (!isColumnReference(params.leftColumn) || !isNonEmptyString(params.newColumn)) return false;
      const hasTerms = Object.prototype.hasOwnProperty.call(params, "terms");
      if (hasTerms) {
        if (
          Object.prototype.hasOwnProperty.call(params, "operator") ||
          Object.prototype.hasOwnProperty.call(params, "rightColumn") ||
          Object.prototype.hasOwnProperty.call(params, "value") ||
          !Array.isArray(params.terms) ||
          params.terms.length < 1 ||
          params.terms.length > MAX_FORMULA_TERMS
        ) {
          return false;
        }
        return params.terms.every((term) => {
          const candidate = exactRecord(term, ["operator"], ["rightColumn", "value"]);
          if (candidate === undefined || !isEnumMember(candidate.operator, FORMULA_OPERATORS)) return false;
          const hasColumn = Object.prototype.hasOwnProperty.call(candidate, "rightColumn");
          const hasValue = Object.prototype.hasOwnProperty.call(candidate, "value");
          return (
            hasColumn !== hasValue &&
            (!hasColumn || isColumnReference(candidate.rightColumn)) &&
            (!hasValue || isFormulaLiteral(candidate.value))
          );
        });
      }
      if (!isEnumMember(params.operator, FORMULA_OPERATORS)) return false;
      const hasColumn = Object.prototype.hasOwnProperty.call(params, "rightColumn");
      const hasValue = Object.prototype.hasOwnProperty.call(params, "value");
      return (
        hasColumn !== hasValue &&
        (!hasColumn || isColumnReference(params.rightColumn)) &&
        (!hasValue || isFormulaLiteral(params.value))
      );
    }
    case "conditionalColumn":
      return (
        isColumnReference(params.column) &&
        isEnumMember(params.columnType, COLUMN_TYPES) &&
        isPredicateFilter(params.predicate) &&
        isNonEmptyString(params.newColumn) &&
        isOneOf(params.resultType, ["string", "boolean"]) &&
        [params.trueValue, params.falseValue, params.missingValue].every(
          (value) =>
            value === null ||
            (typeof value === params.resultType &&
              (typeof value !== "string" || hasAtMostViewValueTextCodePoints(value)))
        )
      );
    case "expression":
      return expressionParamsError(params) === undefined;
    case "textLength":
      return isColumnReference(params.column) && isNonEmptyString(params.newColumn);
    case "denseRank":
      return (
        isColumnReference(params.column) &&
        isOneOf(params.direction, ["asc", "desc"]) &&
        isNonEmptyString(params.newColumn)
      );
    case "oneHotEncode": {
      return (
        isUniqueColumnReferenceArray(params.columns, false) &&
        optional(params, "prefixSeparator", isString) &&
        optional(params, "dropOriginal", isBoolean)
      );
    }
    case "multiLabelBinarize": {
      return (
        isColumnReference(params.column) &&
        isNonEmptyString(params.delimiter) &&
        optional(params, "prefix", isString) &&
        optional(params, "dropOriginal", isBoolean)
      );
    }
    case "findReplace": {
      return (
        isColumnReference(params.column) &&
        isString(params.find) &&
        isString(params.replacement) &&
        optional(params, "regex", isBoolean) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "replaceMatches": {
      return (
        isUniqueColumnReferenceArray(params.columns, false) &&
        isFindQuery(params.find) &&
        isFindReplacement(params.replacement) &&
        isBoolean(params.matchCase) &&
        isBoolean(params.wholeCell) &&
        isOneOf(params.spelling, ["portable", "python", "r"]) &&
        optional(params, "row", isNonNegativeInteger) &&
        (params.row === undefined || params.columns.length === 1)
      );
    }
    case "stripText": {
      return (
        isBulkColumnSelection(params) &&
        optional(params, "characters", (characters) => characters === null || isNonEmptyString(characters)) &&
        optional(params, "newColumn", (newColumn) => isNonEmptyString(newColumn) && hasSingleOutputTarget(params))
      );
    }
    case "splitText": {
      return (
        isColumnReference(params.column) &&
        isNonEmptyString(params.delimiter) &&
        isNonNegativeInteger(params.index) &&
        isNonEmptyString(params.newColumn)
      );
    }
    case "splitTextColumns": {
      return (
        isColumnReference(params.column) &&
        isNonEmptyString(params.delimiter) &&
        isUniqueNonEmptyStringArray(params.newColumns) &&
        params.newColumns.length >= 2 &&
        params.newColumns.length <= 64
      );
    }
    case "extractRegexGroup": {
      if (
        !isColumnReference(params.column) ||
        !isNonEmptyString(params.pattern) ||
        !isInteger(params.group) ||
        !isNonEmptyString(params.newColumn)
      ) {
        return false;
      }
      try {
        portableRegexContract(params.pattern, params.group);
        validatePortableRegexOutputName(params.newColumn);
        return true;
      } catch {
        return false;
      }
    }
    case "capitalizeText":
    case "lowerText":
    case "upperText": {
      return (
        isBulkColumnSelection(params) &&
        optional(params, "newColumn", (newColumn) => isNonEmptyString(newColumn) && hasSingleOutputTarget(params))
      );
    }
    case "minMaxScale":
    case "floorNumber":
    case "ceilNumber": {
      return isColumnReference(params.column) && optional(params, "newColumn", isNonEmptyString);
    }
    case "roundNumber": {
      return (
        isBulkColumnSelection(params) &&
        optional(params, "decimals", isInteger) &&
        optional(params, "newColumn", (newColumn) => isNonEmptyString(newColumn) && hasSingleOutputTarget(params))
      );
    }
    case "formatDatetime": {
      return (
        isColumnReference(params.column) &&
        isNonEmptyString(params.format) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "extractDatetimePart": {
      return (
        isColumnReference(params.column) &&
        isOneOf(params.part, ["year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"]) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "truncateDatetime": {
      return (
        isColumnReference(params.column) &&
        isOneOf(params.part, ["year", "month", "week", "day", "hour", "minute"]) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "dateDiff": {
      return (
        isColumnReference(params.startColumn) &&
        isColumnReference(params.endColumn) &&
        params.startColumn.id !== params.endColumn.id &&
        isOneOf(params.unit, ["day", "hour", "second"]) &&
        isNonEmptyString(params.newColumn)
      );
    }
    case "dateAdd": {
      return (
        isColumnReference(params.column) &&
        isInteger(params.amount) &&
        params.amount >= -1_000_000 &&
        params.amount <= 1_000_000 &&
        isOneOf(params.unit, ["year", "quarter", "month", "week", "day", "hour", "minute", "second"]) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "convertTimezone": {
      return (
        isColumnReference(params.column) &&
        isNonEmptyString(params.timezone) &&
        params.timezone.length <= 255 &&
        /^[A-Za-z][A-Za-z0-9_+./-]*$/u.test(params.timezone) &&
        optional(params, "newColumn", isNonEmptyString)
      );
    }
    case "pivotLonger": {
      if (
        !isUniqueColumnReferenceArray(params.columns, false) ||
        params.columns.length < MIN_PIVOT_LONGER_COLUMNS ||
        params.columns.length > MAX_PIVOT_LONGER_COLUMNS ||
        !isNonEmptyString(params.labelColumn) ||
        !isNonEmptyString(params.valueColumn) ||
        portablePivotLongerNameKey(params.labelColumn) === portablePivotLongerNameKey(params.valueColumn)
      ) {
        return false;
      }
      try {
        validatePivotLongerOutputName(params.labelColumn, "Pivot longer label output name");
        validatePivotLongerOutputName(params.valueColumn, "Pivot longer value output name");
        return true;
      } catch {
        return false;
      }
    }
    case "pivotWider": {
      if (
        !isColumnReference(params.namesFrom) ||
        !isColumnReference(params.valuesFrom) ||
        params.namesFrom.id === params.valuesFrom.id ||
        !Array.isArray(params.outputs) ||
        params.outputs.length < MIN_PIVOT_WIDER_OUTPUTS ||
        params.outputs.length > MAX_PIVOT_WIDER_OUTPUTS
      ) {
        return false;
      }
      const keyValues: string[] = [];
      const outputKeys: string[] = [];
      try {
        for (const [index, output] of params.outputs.entries()) {
          const item = exactRecord(output, ["key", "name"]);
          if (item === undefined || !isTypedSelectionToken(item.key) || !isNonEmptyString(item.name)) return false;
          keyValues.push(pivotWiderKeyValue(item.key as TypedSelectionToken));
          validatePivotWiderOutputName(item.name, `Pivot wider output ${index + 1} name`);
          outputKeys.push(portablePivotWiderNameKey(item.name));
        }
      } catch {
        return false;
      }
      return new Set(keyValues).size === keyValues.length && new Set(outputKeys).size === outputKeys.length;
    }
    case "lookupColumns":
      return isLookupColumnsParams(params);
    case "joinTables":
      return isJoinTablesParams(params);
    case "windowFunction":
      return isWindowFunctionParams(params);
    case "binColumn":
      return isBinColumnParams(params);
    case "groupBy": {
      if (!isUniqueColumnReferenceArray(params.keys, false) || !Array.isArray(params.aggregations)) {
        return false;
      }
      const keyNames = new Set(params.keys.map((reference) => reference.name));
      const aliases: string[] = [];
      for (const aggregation of params.aggregations) {
        if (!isAggregation(aggregation)) return false;
        aliases.push(aggregation.alias);
      }
      if (aliases.length === 0) return false;
      return new Set(aliases).size === aliases.length && aliases.every((alias) => !keyNames.has(alias));
    }
    case "byExample":
      return isByExampleParams(params);
    case "customCode":
      return (
        isNonEmptyTrimmedString(params.code) && hasAtMostStrictUtf8Bytes(params.code, MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES)
      );
    case "sqlQuery":
      return typeof params.query === "string" && sqlQueryError(params.query) === undefined;
    case "sliceRows": {
      if (!isOneOf(params.mode, ["first", "last", "random"])) return false;
      const hasCount = Object.prototype.hasOwnProperty.call(params, "count");
      const hasPercentage = Object.prototype.hasOwnProperty.call(params, "percentage");
      const hasSeed = Object.prototype.hasOwnProperty.call(params, "seed");
      const hasStratify = Object.prototype.hasOwnProperty.call(params, "stratifyColumn");
      if (params.mode === "first" || params.mode === "last") {
        return hasCount && !hasPercentage && !hasSeed && !hasStratify && isNonNegativeSafeInteger(params.count);
      }
      if (
        !hasSeed ||
        !isNonNegativeInteger(params.seed) ||
        params.seed > 2147483647 ||
        hasCount === hasPercentage ||
        (hasCount && !isNonNegativeSafeInteger(params.count)) ||
        (hasPercentage && (!isFiniteNumber(params.percentage) || params.percentage <= 0 || params.percentage > 100)) ||
        (hasStratify && !isColumnReference(params.stratifyColumn))
      ) {
        return false;
      }
      return true;
    }
    case "combineColumns":
      return (
        isUniqueColumnReferenceArray(params.columns, false) &&
        (params.columns as readonly unknown[]).length >= 2 &&
        (params.columns as readonly unknown[]).length <= 16 &&
        isNonEmptyString(params.delimiter) &&
        isOneOf(params.nullHandling, ["skipNulls", "propagateNull", "emptyString"]) &&
        isNonEmptyString(params.newColumn)
      );
    case "appendFile": {
      const hasFile = Object.prototype.hasOwnProperty.call(params, "file");
      const hasVariable = Object.prototype.hasOwnProperty.call(params, "variable");
      if (hasFile === hasVariable) return false;
      return hasFile ? isLookupFile(params.file) : isAppendVariableName(params.variable);
    }
    default:
      return false;
  }
}

function isBulkColumnSelection(params: UnknownRecord): boolean {
  if (!hasExclusiveColumnSelection(params as { column?: ColumnReference; columns?: readonly ColumnReference[] })) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(params, "column")) return isColumnReference(params.column);
  const columns = params.columns;
  return (
    Array.isArray(columns) &&
    columns.length >= 1 &&
    columns.length <= 64 &&
    columns.every(isColumnReference) &&
    new Set(columns.map((reference) => (reference as ColumnReference).id)).size === columns.length
  );
}

function isBinColumnParams(params: UnknownRecord): boolean {
  if (!isColumnReference(params.column) || !isNonEmptyString(params.newColumn)) return false;
  const method = params.method;
  const hasBinCount = Object.prototype.hasOwnProperty.call(params, "binCount");
  const hasQuantile = Object.prototype.hasOwnProperty.call(params, "quantile");
  const hasThresholds = Object.prototype.hasOwnProperty.call(params, "thresholds");
  if (method === "equalWidth") {
    return (
      hasBinCount &&
      !hasQuantile &&
      !hasThresholds &&
      isInteger(params.binCount) &&
      (params.binCount as number) >= 2 &&
      (params.binCount as number) <= 64
    );
  }
  if (method === "quantile") {
    return hasQuantile && !hasBinCount && !hasThresholds && isOneOf(params.quantile, ["quartiles", "deciles"]);
  }
  if (method === "custom") {
    if (!hasThresholds || hasBinCount || hasQuantile || !Array.isArray(params.thresholds)) return false;
    if (params.thresholds.length < 1 || params.thresholds.length > 64) return false;
    if (!params.thresholds.every(isFiniteNumber)) return false;
    return (params.thresholds as number[]).every(
      (threshold, index, thresholds) => index === 0 || (thresholds[index - 1] as number) < threshold
    );
  }
  return false;
}

function isWindowFunctionParams(params: UnknownRecord): boolean {
  const functionName = params.function;
  if (!isOneOf(functionName, WINDOW_FUNCTIONS)) return false;
  if (
    !Array.isArray(params.partitionBy) ||
    params.partitionBy.length > 8 ||
    !isUniqueColumnReferenceArray(params.partitionBy, true)
  ) {
    return false;
  }
  if (
    !Array.isArray(params.orderBy) ||
    params.orderBy.length > 8 ||
    !isUniqueTransformSortRuleArray(params.orderBy, true)
  ) {
    return false;
  }
  if (!isNonEmptyString(params.newColumn)) return false;
  const hasColumn = Object.prototype.hasOwnProperty.call(params, "column");
  const ranking = functionName === "row_number" || functionName === "rank" || functionName === "dense_rank";
  if (ranking) {
    if (hasColumn) return false;
  } else if (!hasColumn || !isColumnReference(params.column)) {
    return false;
  }
  const hasOffset = Object.prototype.hasOwnProperty.call(params, "offset");
  if (
    hasOffset &&
    ((functionName !== "lag" && functionName !== "lead") ||
      !isPositiveInteger(params.offset) ||
      params.offset > 1_000_000)
  ) {
    return false;
  }
  const rolling = functionName === "rolling_mean" || functionName === "rolling_sum";
  const hasWindow = Object.prototype.hasOwnProperty.call(params, "window");
  if (rolling) {
    if (!hasWindow || !isPositiveInteger(params.window) || params.window > 1_000_000) return false;
  } else if (hasWindow) {
    return false;
  }
  return true;
}

function isAppendVariableName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    !/[\r\n]/u.test(value) &&
    hasAtMostStrictUtf8Bytes(value, 1024)
  );
}

export function isLookupFile(value: unknown): value is LookupFile {
  const file = exactRecord(value, ["path", "format"]);
  return (
    file !== undefined &&
    isOneOf(file.format, LOOKUP_FILE_FORMATS) &&
    isString(file.path) &&
    isLookupFilePath(file.path, file.format as (typeof LOOKUP_FILE_FORMATS)[number])
  );
}

function isLookupColumnsParams(params: UnknownRecord): boolean {
  const { keys, columns } = params;
  if (
    !isLookupFile(params.file) ||
    !Array.isArray(keys) ||
    keys.length < 1 ||
    keys.length > MAX_LOOKUP_KEYS ||
    !Array.isArray(columns) ||
    columns.length < 1 ||
    columns.length > MAX_LOOKUP_OUTPUTS
  ) {
    return false;
  }
  const keyIds = new Set<string>();
  const keyNames = new Set<string>();
  const lookupNames = new Set<string>();
  const newNames = new Set<string>();
  try {
    for (const [index, value] of keys.entries()) {
      const key = exactRecord(value, ["column", "lookupColumn"]);
      if (key === undefined || !isColumnReference(key.column) || !isString(key.lookupColumn)) return false;
      validatePivotLongerOutputName(key.lookupColumn, `Lookup key ${index + 1} lookup column`);
      if (keyIds.has(key.column.id) || keyNames.has(key.lookupColumn)) return false;
      keyIds.add(key.column.id);
      keyNames.add(key.lookupColumn);
    }
    for (const [index, value] of columns.entries()) {
      const column = exactRecord(value, ["lookupColumn", "newColumn"]);
      if (column === undefined || !isString(column.lookupColumn) || !isString(column.newColumn)) return false;
      validatePivotLongerOutputName(column.lookupColumn, `Looked-up column ${index + 1}`);
      validatePivotLongerOutputName(column.newColumn, `Looked-up column ${index + 1} new name`);
      const newName = portablePivotLongerNameKey(column.newColumn);
      if (lookupNames.has(column.lookupColumn) || newNames.has(newName)) return false;
      lookupNames.add(column.lookupColumn);
      newNames.add(newName);
    }
  } catch {
    return false;
  }
  return true;
}

function isJoinTablesParams(params: UnknownRecord): boolean {
  if (!isOneOf(params.joinType, ["inner", "left", "right", "full", "semi", "anti"])) return false;
  const hasFile = Object.prototype.hasOwnProperty.call(params, "file");
  const hasVariable = Object.prototype.hasOwnProperty.call(params, "variable");
  if (hasFile === hasVariable) return false;
  if (hasFile ? !isLookupFile(params.file) : !isAppendVariableName(params.variable)) return false;
  const { keys, columns } = params;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_LOOKUP_KEYS) return false;
  if (!Array.isArray(columns) || columns.length > MAX_LOOKUP_OUTPUTS) return false;
  if ((params.joinType === "semi" || params.joinType === "anti") && columns.length > 0) return false;
  const keyIds = new Set<string>();
  const rightKeys = new Set<string>();
  const rightOutputs = new Set<string>();
  const newNames = new Set<string>();
  try {
    for (const [index, value] of keys.entries()) {
      const key = exactRecord(value, ["column", "rightColumn"]);
      if (key === undefined || !isColumnReference(key.column) || !isNonEmptyString(key.rightColumn)) return false;
      validatePivotLongerOutputName(key.rightColumn, `Join key ${index + 1}`);
      if (keyIds.has(key.column.id) || rightKeys.has(key.rightColumn)) return false;
      keyIds.add(key.column.id);
      rightKeys.add(key.rightColumn);
    }
    for (const [index, value] of columns.entries()) {
      const column = exactRecord(value, ["rightColumn", "newColumn"]);
      if (column === undefined || !isNonEmptyString(column.rightColumn) || !isNonEmptyString(column.newColumn)) {
        return false;
      }
      validatePivotLongerOutputName(column.rightColumn, `Joined column ${index + 1}`);
      validatePivotLongerOutputName(column.newColumn, `Joined column ${index + 1} new name`);
      const newName = portablePivotLongerNameKey(column.newColumn);
      if (rightOutputs.has(column.rightColumn) || newNames.has(newName)) return false;
      rightOutputs.add(column.rightColumn);
      newNames.add(newName);
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Runtime metadata and persisted cleaning state must retain the exact program
 * selected for a by-example step. New preview requests may omit it so the
 * runtime can synthesize a candidate, but replay must never synthesize again.
 */
export function isRetainedTransformStep(value: unknown): value is TransformStep {
  return isTransformStep(value) && (value.kind !== "byExample" || value.params.program !== undefined);
}

function isAggregation(value: unknown): value is { column: ColumnReference; operation: string; alias: string } {
  const candidate = exactRecord(value, ["column", "operation", "alias"]);
  return (
    candidate !== undefined &&
    isColumnReference(candidate.column) &&
    isEnumMember(candidate.operation, AGGREGATIONS) &&
    isNonEmptyString(candidate.alias)
  );
}

function isByExampleParams(candidate: UnknownRecord): boolean {
  const sourceColumns = candidate.sourceColumns;
  const examples = candidate.examples;
  const hasProgram = Object.prototype.hasOwnProperty.call(candidate, "program");
  const hasWarnings = Object.prototype.hasOwnProperty.call(candidate, "warnings");
  if (
    !Array.isArray(sourceColumns) ||
    sourceColumns.length === 0 ||
    sourceColumns.length > MAX_BY_EXAMPLE_SOURCE_COLUMNS ||
    !isNonEmptyString(candidate.newColumn) ||
    !Array.isArray(examples) ||
    examples.length < 2 ||
    examples.length > MAX_BY_EXAMPLE_EXAMPLES ||
    (hasWarnings && (!Array.isArray(candidate.warnings) || candidate.warnings.length > MAX_BY_EXAMPLE_WARNINGS)) ||
    (hasProgram && !hasBoundedByExampleProgramShape(candidate.program))
  ) {
    return false;
  }
  if (!isUniqueColumnReferenceArray(sourceColumns, false)) return false;
  const budget: ByExampleValidationBudget = {
    remainingNodes: MAX_BY_EXAMPLE_PROGRAM_NODES,
    remainingTextBytes: MAX_BY_EXAMPLE_TEXT_UTF8_BYTES
  };
  if (
    !sourceColumns.every(
      (reference) => consumeByExampleString(reference.id, budget) && consumeByExampleString(reference.name, budget)
    ) ||
    !consumeByExampleString(candidate.newColumn, budget) ||
    !examples.every((example) => isByExampleItem(example, sourceColumns, budget))
  ) {
    return false;
  }
  const sourceById = new Map(sourceColumns.map((reference) => [reference.id, reference.name]));
  return (
    optional(candidate, "program", (program) => isByExampleProgram(program, 0, sourceById, budget)) &&
    optional(
      candidate,
      "warnings",
      (warnings) =>
        Array.isArray(warnings) &&
        warnings.length <= MAX_BY_EXAMPLE_WARNINGS &&
        warnings.every((warning) => isString(warning) && consumeByExampleString(warning, budget))
    ) &&
    optional(candidate, "candidateCount", isPositiveByExampleSafeInteger)
  );
}

interface ByExampleValidationBudget {
  remainingNodes: number;
  remainingTextBytes: number;
}

function hasBoundedByExampleProgramShape(value: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  const visited = new WeakSet<object>();
  let nodes = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) return false;
    nodes += 1;
    if (
      nodes > MAX_BY_EXAMPLE_PROGRAM_NODES ||
      current.depth > MAX_BY_EXAMPLE_PROGRAM_DEPTH ||
      !isRecord(current.value) ||
      typeof current.value.kind !== "string" ||
      visited.has(current.value)
    ) {
      return false;
    }
    visited.add(current.value);
    const nested = (child: unknown) => pending.push({ value: child, depth: current.depth + 1 });
    switch (current.value.kind) {
      case "column":
      case "literal":
        break;
      case "slice":
      case "split":
      case "regexExtract":
      case "regexReplace":
      case "case":
      case "datetimeFormat":
        nested(current.value.input);
        break;
      case "concat": {
        const parts = current.value.parts;
        if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_BY_EXAMPLE_CONCAT_PARTS) {
          return false;
        }
        for (const part of parts) nested(part);
        break;
      }
      case "arithmetic":
        nested(current.value.left);
        nested(current.value.right);
        break;
      default:
        return false;
    }
  }
  return true;
}

function isByExampleItem(
  value: unknown,
  sourceColumns: readonly ColumnReference[],
  budget: ByExampleValidationBudget
): boolean {
  const candidate = exactRecord(value, ["inputs", "output"]);
  return (
    candidate !== undefined &&
    Array.isArray(candidate.inputs) &&
    candidate.inputs.length === sourceColumns.length &&
    candidate.inputs.every((input) => isBoundedByExampleScalar(input, budget)) &&
    isBoundedByExampleScalar(candidate.output, budget)
  );
}

function isByExampleProgram(
  value: unknown,
  depth: number,
  sourceById: ReadonlyMap<string, string>,
  budget: ByExampleValidationBudget
): boolean {
  budget.remainingNodes -= 1;
  if (
    budget.remainingNodes < 0 ||
    depth > MAX_BY_EXAMPLE_PROGRAM_DEPTH ||
    !isRecord(value) ||
    typeof value.kind !== "string" ||
    !consumeByExampleString(value.kind, budget)
  ) {
    return false;
  }
  const nested = (candidate: unknown) => isByExampleProgram(candidate, depth + 1, sourceById, budget);
  switch (value.kind) {
    case "column": {
      const candidate = exactRecord(value, ["kind", "column"]);
      return (
        candidate !== undefined &&
        isColumnReference(candidate.column) &&
        consumeByExampleString(candidate.column.id, budget) &&
        consumeByExampleString(candidate.column.name, budget) &&
        sourceById.get(candidate.column.id) === candidate.column.name
      );
    }
    case "literal": {
      const candidate = exactRecord(value, ["kind", "value"]);
      return candidate !== undefined && isBoundedByExampleScalar(candidate.value, budget);
    }
    case "slice": {
      const candidate = exactRecord(value, ["kind", "input", "start"], ["stop"]);
      return (
        candidate !== undefined &&
        isNonNegativeByExampleSafeInteger(candidate.start) &&
        optional(
          candidate,
          "stop",
          (stop) => stop === null || (isNonNegativeByExampleSafeInteger(stop) && stop >= (candidate.start as number))
        ) &&
        nested(candidate.input)
      );
    }
    case "split": {
      const candidate = exactRecord(value, ["kind", "input", "delimiter", "index"]);
      return (
        candidate !== undefined &&
        isString(candidate.delimiter) &&
        consumeByExampleString(candidate.delimiter, budget) &&
        isNonNegativeByExampleSafeInteger(candidate.index) &&
        nested(candidate.input)
      );
    }
    case "concat": {
      const candidate = exactRecord(value, ["kind", "parts"]);
      return (
        candidate !== undefined &&
        Array.isArray(candidate.parts) &&
        candidate.parts.length > 0 &&
        candidate.parts.length <= MAX_BY_EXAMPLE_CONCAT_PARTS &&
        candidate.parts.every(nested)
      );
    }
    case "regexExtract": {
      const candidate = exactRecord(value, ["kind", "input", "pattern", "group"]);
      return (
        candidate !== undefined &&
        isString(candidate.pattern) &&
        consumeByExampleString(candidate.pattern, budget) &&
        isByExampleSafeInteger(candidate.group) &&
        nested(candidate.input)
      );
    }
    case "regexReplace": {
      const candidate = exactRecord(value, ["kind", "input", "pattern", "replacement"]);
      return (
        candidate !== undefined &&
        isString(candidate.pattern) &&
        consumeByExampleString(candidate.pattern, budget) &&
        isString(candidate.replacement) &&
        consumeByExampleString(candidate.replacement, budget) &&
        nested(candidate.input)
      );
    }
    case "case": {
      const candidate = exactRecord(value, ["kind", "style", "input"]);
      return (
        candidate !== undefined &&
        isString(candidate.style) &&
        isOneOf(candidate.style, ["lower", "upper", "capitalize"]) &&
        consumeByExampleString(candidate.style, budget) &&
        nested(candidate.input)
      );
    }
    case "datetimeFormat": {
      const candidate = exactRecord(value, ["kind", "input", "inputFormat", "outputFormat"]);
      return (
        candidate !== undefined &&
        isString(candidate.inputFormat) &&
        consumeByExampleString(candidate.inputFormat, budget) &&
        isString(candidate.outputFormat) &&
        consumeByExampleString(candidate.outputFormat, budget) &&
        nested(candidate.input)
      );
    }
    case "arithmetic": {
      const candidate = exactRecord(value, ["kind", "left", "operator", "right"]);
      return (
        candidate !== undefined &&
        isString(candidate.operator) &&
        isOneOf(candidate.operator, ["add", "subtract", "multiply", "divide"]) &&
        consumeByExampleString(candidate.operator, budget) &&
        nested(candidate.left) &&
        nested(candidate.right)
      );
    }
    default:
      return false;
  }
}

function isBoundedByExampleScalar(
  value: unknown,
  budget: ByExampleValidationBudget
): value is string | number | boolean | null {
  return (
    (value === null || isBoolean(value) || isSafeJsonNumber(value) || isString(value)) &&
    (typeof value !== "string" || consumeByExampleString(value, budget))
  );
}

function consumeByExampleString(value: string, budget: ByExampleValidationBudget): boolean {
  const byteLength = strictUtf8ByteLength(value, MAX_BY_EXAMPLE_STRING_UTF8_BYTES);
  if (
    byteLength === undefined ||
    byteLength > MAX_BY_EXAMPLE_STRING_UTF8_BYTES ||
    byteLength > budget.remainingTextBytes
  ) {
    return false;
  }
  budget.remainingTextBytes -= byteLength;
  return true;
}
