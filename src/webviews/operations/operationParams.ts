import { MAX_FORMULA_TERMS, parseFormulaLiteral } from "../../shared/formulaLiteral";
import {
  expressionColumnReferences,
  expressionParamsError,
  validateExpressionParams
} from "../../shared/expressionAst";
import { isFormulaOperator } from "../../shared/formulaTerms";
import { replaceMatchesIsPortable } from "../../shared/find";
import { isExtractStructFieldMappings } from "../../shared/extractStructFields";
import { sqlQueryError } from "../../shared/sqlQuery";
import { convertTypeTargets } from "../../shared/convertType";
import { transformViewFilterModel, type FilterModel } from "../../shared/filterModel";
import {
  createPredicate,
  hasCompletePredicateValues,
  operatorRequiresValue,
  viewPredicateOperators
} from "../../shared/filterModel";
import type {
  ColumnReference,
  ColumnSchema,
  OperationKind,
  TransformFilterModel,
  TransformStep
} from "../../shared/protocol";
import { hasAtMostViewValueTextCodePoints } from "../../shared/viewValueLimits";
import { buildFillMissingParams } from "./fillMissingModel";
import { portableRegexContract, validatePortableRegexOutputName } from "../../shared/portableRegex";
import { portablePivotLongerNameKey, validatePivotLongerOutputName } from "../../shared/pivotLonger";
import { orderedColumnTypes, textColumnTypes } from "./operationFieldCompatibility";
import {
  isLookupFilePath,
  LOOKUP_FILE_FORMATS,
  LOOKUP_KEY_TYPES,
  MAX_LOOKUP_KEYS,
  MAX_LOOKUP_OUTPUTS
} from "../../shared/lookupColumns";
import {
  MAX_PIVOT_WIDER_COLUMNS,
  pivotWiderKeyValue,
  portablePivotWiderNameKey,
  validatePivotWiderOutputName
} from "../../shared/pivotWider";

export type OperationParamsFor<Kind extends OperationKind> = Extract<TransformStep, { kind: Kind }>["params"];

export function buildParams<Kind extends OperationKind>(
  kind: Kind,
  form: FormData,
  filterModel: FilterModel,
  availableColumns: readonly ColumnSchema[],
  savedFilterModel?: TransformFilterModel
): OperationParamsFor<Kind>;
export function buildParams(
  kind: OperationKind,
  form: FormData,
  filterModel: FilterModel,
  availableColumns: readonly ColumnSchema[],
  savedFilterModel?: TransformFilterModel
): Record<string, unknown> {
  const value = (name: string) => String(form.get(name) ?? "");
  const optional = (target: Record<string, unknown>, name: string, transformed = value(name)) => {
    if (transformed !== "") target[name] = transformed;
  };
  const columnReference = (name: string) => referenceForId(value(name), availableColumns);
  const columnReferences = (name: string) =>
    form
      .getAll(name)
      .map(String)
      .map((id) => referenceForId(id, availableColumns));
  const requiredColumnReferences = (name: string, label: string) => {
    const references = columnReferences(name);
    if (references.length === 0) throw new Error(`${label} requires at least one compatible column.`);
    return references;
  };
  const bulkColumnReferences = (name: string, label: string) => {
    const references = requiredColumnReferences(name, label);
    if (references.length > 64) throw new Error(`${label} supports at most 64 columns.`);
    if (new Set(references.map((reference) => reference.id)).size !== references.length) {
      throw new Error(`${label} requires distinct columns.`);
    }
    return references;
  };
  const optionalSingleOutput = (target: Record<string, unknown>, columns: readonly ColumnReference[]) => {
    const output = value("newColumn");
    if (output === "") return;
    if (columns.length !== 1) {
      throw new Error("An output column name is only allowed when one column is selected.");
    }
    target.newColumn = output;
  };

  switch (kind) {
    case "sortRows": {
      const columns = columnReferences("sortColumn");
      if (columns.length === 0) throw new Error("Sort rows requires at least one sort rule.");
      const directions = form.getAll("sortDirection").map(String);
      const nulls = form.getAll("sortNulls").map(String);
      return {
        rules: columns.map((column, index) => ({
          column,
          direction: directions[index],
          nulls: nulls[index]
        }))
      };
    }
    case "filterRows": {
      const useSaved = savedFilterModel !== undefined && value("filterSource") !== "current";
      return { filterModel: useSaved ? savedFilterModel : transformViewFilterModel(filterModel, availableColumns) };
    }
    case "dropMissingRows": {
      const columns = columnReferences("columns");
      return { ...(columns.length > 0 ? { columns } : {}), how: value("how") };
    }
    case "fillMissingValues":
      return { ...buildFillMissingParams(form, availableColumns) };
    case "dropDuplicates": {
      const params: Record<string, unknown> = { keep: value("keep") };
      const columns = columnReferences("columns");
      if (columns.length) params.columns = columns;
      return params;
    }
    case "markDuplicates":
      return {
        columns: requiredColumnReferences("columns", "Mark duplicates"),
        newColumn: value("newColumn")
      };
    case "selectColumns":
    case "dropColumns":
      return {
        columns: requiredColumnReferences("columns", kind === "selectColumns" ? "Select columns" : "Drop columns")
      };
    case "oneHotEncode":
      return {
        columns: requiredColumnReferences("columns", "One-hot encoding"),
        prefixSeparator: value("prefixSeparator"),
        dropOriginal: form.has("dropOriginal")
      };
    case "renameColumn":
    case "cloneColumn":
      return { column: columnReference("column"), newName: value("newName") };
    case "explodeList": {
      const column = columnReference("column");
      if (availableColumns.find((candidate) => candidate.id === column.id)?.type !== "list")
        throw new Error("Choose a List column to expand into rows.");
      return { column };
    }
    case "extractStructFields": {
      const column = columnReference("column");
      if (availableColumns.find((candidate) => candidate.id === column.id)?.type !== "struct")
        throw new Error("Choose a Struct column to extract fields.");
      const fields = form.getAll("structField").map(String);
      const outputs = form.getAll("structOutput").map(String);
      const params = { column, fields: fields.map((field, index) => ({ field, newColumn: outputs[index] })) };
      if (fields.length !== outputs.length || !isExtractStructFieldMappings(params.fields))
        throw new Error(
          "Choose 1 to 64 unique fields and unique output names. Each name must be nonempty, single-line Unicode of at most 1,024 UTF-8 bytes."
        );
      return params;
    }
    case "castColumn": {
      const columns = bulkColumnReferences("columns", "Cast column");
      const dtype = value("dtype");
      const inputFormat = value("inputFormat");
      if (
        inputFormat &&
        columns.some((column) => availableColumns.find((candidate) => candidate.id === column.id)?.type !== "string")
      ) {
        throw new Error("An input date format requires a Text column. Convert the column to Text first.");
      }
      for (const column of columns) {
        const source = availableColumns.find((candidate) => candidate.id === column.id);
        if (!source || !convertTypeTargets(source.type).includes(dtype as never)) {
          throw new Error(`Convert type cannot turn ${source?.name ?? "the selected column"} into ${dtype}.`);
        }
      }
      return { columns, dtype, ...(inputFormat ? { inputFormat } : {}) };
    }
    case "formula": {
      const leftColumn = columnReference("leftColumn");
      const newColumn = value("newColumn");
      const termOperators = form.getAll("formulaTermOperator").map(String);
      if (termOperators.length > 0) {
        const termModes = form.getAll("formulaTermMode").map(String);
        const termValues = form.getAll("formulaTermValue").map(String);
        const termColumns = form.getAll("formulaTermColumn").map(String);
        if (termOperators.length > MAX_FORMULA_TERMS) {
          throw new Error(`Formula supports at most ${MAX_FORMULA_TERMS} terms.`);
        }
        if (
          termModes.length !== termOperators.length ||
          termValues.length !== termOperators.length ||
          termColumns.length !== termOperators.length
        ) {
          throw new Error("Formula terms are incomplete.");
        }
        const terms = termOperators.map((operator, index) => {
          if (!isFormulaOperator(operator)) throw new Error("Choose a supported formula operator.");
          if (termModes[index] === "column") {
            const id = termColumns[index] ?? "";
            if (id === "") throw new Error("Formula requires one finite numeric value or a right column.");
            return { operator, rightColumn: referenceForId(id, availableColumns) };
          }
          if (termModes[index] !== "value") throw new Error("Choose a formula operand type.");
          return { operator, value: parseFormulaLiteral(termValues[index] ?? "") };
        });
        if (terms.length === 1) return { leftColumn, ...terms[0], newColumn };
        return { leftColumn, newColumn, terms };
      }
      return {
        leftColumn,
        operator: value("operator"),
        newColumn,
        ...(value("operandMode") === "column"
          ? { rightColumn: columnReference("rightColumn") }
          : { value: parseFormulaLiteral(value("value")) })
      };
    }
    case "expression": {
      let expression: unknown;
      try {
        expression = JSON.parse(value("expression"));
      } catch {
        throw new TypeError("Expression definition must be valid JSON.");
      }
      const candidate = { newColumn: value("newColumn"), resultType: value("resultType"), expression };
      const error = expressionParamsError(candidate);
      if (error) throw new TypeError(error);
      const params = validateExpressionParams(candidate);
      if (params.newColumn.toLowerCase().startsWith("__open_wrangler_internal_row_id_")) {
        throw new TypeError("Open Wrangler's reserved private row-identity prefix may not be used as an output name.");
      }
      for (const entry of expressionColumnReferences(params.expression)) {
        const column = availableColumns.find((candidateColumn) => candidateColumn.id === entry.reference.id);
        if (!column || column.name !== entry.reference.name || column.type !== entry.columnType) {
          throw new TypeError(
            "Expression references a column that is no longer available or changed type. Rebuild that part."
          );
        }
      }
      return { ...params };
    }
    case "conditionalColumn": {
      const column = columnReference("column");
      const input = availableColumns.find((candidate) => candidate.id === column.id);
      if (!input || input.type !== value("columnType")) {
        throw new Error("The condition column type changed. Choose the column again.");
      }
      const operator = viewPredicateOperators(input.type).find((candidate) => candidate === value("operator"));
      if (!operator) throw new Error("Choose a compatible condition operator.");
      if (
        operatorRequiresValue(operator) &&
        (!form.has("predicateValue") ||
          (operator === "between" && !form.has("secondPredicateValue")) ||
          (input.type !== "string" &&
            !hasCompletePredicateValues(operator, value("predicateValue"), value("secondPredicateValue"))))
      )
        throw new Error("Complete the condition comparison values.");
      const resultType = value("resultType");
      if (resultType !== "string" && resultType !== "boolean") throw new Error("Choose Text or Boolean results.");
      const result = (name: string): string | boolean | null => {
        const choice = value(`${name}Choice`);
        if (choice === "null") return null;
        if (resultType === "boolean" && (choice === "true" || choice === "false")) return choice === "true";
        if (resultType === "string" && choice === "string" && form.has(name)) {
          const text = value(name);
          if (hasAtMostViewValueTextCodePoints(text)) return text;
          throw new Error("Conditional text results exceed the text limit.");
        }
        throw new Error("Choose each conditional result for the selected output type.");
      };
      return {
        column,
        columnType: input.type,
        predicate: createPredicate(operator, value("predicateValue"), value("secondPredicateValue"), input.type),
        newColumn: value("newColumn"),
        resultType,
        trueValue: result("trueValue"),
        falseValue: result("falseValue"),
        missingValue: result("missingValue")
      };
    }
    case "textLength":
      return { column: columnReference("column"), newColumn: value("newColumn") };
    case "denseRank":
      return { column: columnReference("column"), direction: value("direction"), newColumn: value("newColumn") };
    case "multiLabelBinarize": {
      const params: Record<string, unknown> = {
        column: columnReference("column"),
        delimiter: value("delimiter"),
        dropOriginal: form.has("dropOriginal")
      };
      if (value("prefixMode") === "custom") params.prefix = value("prefix");
      return params;
    }
    case "findReplace": {
      const params: Record<string, unknown> = {
        column: columnReference("column"),
        find: value("find"),
        replacement: value("replacement"),
        regex: form.has("regex")
      };
      optional(params, "newColumn");
      return params;
    }
    case "replaceMatches": {
      const columns = requiredColumnReferences("columns", "Replace matches");
      const options = { text: value("find"), matchCase: form.has("matchCase"), wholeCell: form.has("wholeCell") };
      const types = columns.map((reference) => availableColumns.find((column) => column.id === reference.id)?.type);
      const portable = types.every((type) => type !== undefined && replaceMatchesIsPortable(type, options));
      const params: Record<string, unknown> = {
        columns,
        find: options.text,
        replacement: value("replacement"),
        matchCase: options.matchCase,
        wholeCell: options.wholeCell,
        spelling: portable ? "portable" : value("language") === "r" ? "r" : "python"
      };
      if (form.has("row")) params.row = Number(value("row"));
      return params;
    }
    case "stripText": {
      const columns = bulkColumnReferences("columns", "Strip text");
      const params: Record<string, unknown> = { columns };
      optional(params, "characters");
      optionalSingleOutput(params, columns);
      return params;
    }
    case "splitText":
      return {
        column: columnReference("column"),
        delimiter: value("delimiter"),
        index: Number(value("index")),
        newColumn: value("newColumn")
      };
    case "splitTextColumns": {
      const delimiter = value("delimiter");
      const newColumns = form.getAll("newColumns").map(String);
      if (delimiter.length === 0) throw new TypeError("Split text into columns requires a literal delimiter.");
      if (
        newColumns.length < 2 ||
        newColumns.length > 64 ||
        newColumns.some((name) => name.length === 0) ||
        new Set(newColumns).size !== newColumns.length
      ) {
        throw new TypeError("Split text into columns requires 2 to 64 unique output names.");
      }
      return {
        column: columnReference("column"),
        delimiter,
        newColumns
      };
    }
    case "pivotLonger": {
      const columns = columnReferences("columns");
      if (columns.length < 2 || columns.length > 64) {
        throw new TypeError("Pivot longer requires 2 to 64 ordered columns.");
      }
      if (new Set(columns.map((column) => column.id)).size !== columns.length) {
        throw new TypeError("Pivot longer requires unique ordered columns.");
      }
      const selected = columns.map((reference) => {
        const column = availableColumns.find((candidate) => candidate.id === reference.id);
        if (!column) throw new TypeError("Pivot longer contains an unavailable column.");
        return column;
      });
      if (selected.some((column) => column.type !== selected[0]!.type || column.rawType !== selected[0]!.rawType)) {
        throw new TypeError("Pivot longer requires columns with one exactly compatible scalar type.");
      }
      const labelColumn = value("labelColumn");
      const valueColumn = value("valueColumn");
      validatePivotLongerOutputName(labelColumn, "Pivot longer label output name");
      validatePivotLongerOutputName(valueColumn, "Pivot longer value output name");
      const existing = new Set(availableColumns.map((column) => portablePivotLongerNameKey(column.name)));
      const labelKey = portablePivotLongerNameKey(labelColumn);
      const valueKey = portablePivotLongerNameKey(valueColumn);
      if (labelKey === valueKey || existing.has(labelKey) || existing.has(valueKey)) {
        throw new TypeError("Pivot-longer output names must be distinct from each other and the input schema.");
      }
      return { columns, labelColumn, valueColumn };
    }
    case "lookupColumns": {
      const path = value("lookupFilePath");
      const format = LOOKUP_FILE_FORMATS.find((candidate) => candidate === value("lookupFileFormat"));
      if (!path || !format) throw new TypeError("Choose a lookup file first.");
      const keyColumns = columnReferences("lookupKeyColumn");
      const keyLookupColumns = form.getAll("lookupKeyLookupColumn").map(String);
      if (
        keyColumns.length < 1 ||
        keyColumns.length > MAX_LOOKUP_KEYS ||
        keyLookupColumns.length !== keyColumns.length ||
        keyLookupColumns.includes("")
      ) {
        throw new TypeError(`Match 1 to ${MAX_LOOKUP_KEYS} key columns, each with a lookup column of the same type.`);
      }
      if (new Set(keyColumns.map((column) => column.id)).size !== keyColumns.length) {
        throw new TypeError("Match each key column only once.");
      }
      if (new Set(keyLookupColumns).size !== keyLookupColumns.length) {
        throw new TypeError("Match each lookup key column only once.");
      }
      const lookupColumns = form.getAll("lookupOutputColumn").map(String);
      const newColumns = form.getAll("lookupOutputName").map(String);
      if (
        lookupColumns.length < 1 ||
        lookupColumns.length > MAX_LOOKUP_OUTPUTS ||
        newColumns.length !== lookupColumns.length ||
        lookupColumns.includes("")
      ) {
        throw new TypeError(`Add 1 to ${MAX_LOOKUP_OUTPUTS} lookup columns.`);
      }
      if (new Set(lookupColumns).size !== lookupColumns.length) {
        throw new TypeError("Add each lookup column only once.");
      }
      const existing = new Map(
        availableColumns.map((column) => [portablePivotLongerNameKey(column.name), column.name])
      );
      const added = new Set<string>();
      for (const [index, name] of newColumns.entries()) {
        validatePivotLongerOutputName(name, `New column ${index + 1}`);
        const nameKey = portablePivotLongerNameKey(name);
        const taken = existing.get(nameKey);
        if (taken !== undefined) {
          throw new TypeError(`The data already has a column named ${taken}. Rename new column ${index + 1}.`);
        }
        if (added.has(nameKey)) throw new TypeError("Give each new column a different name.");
        added.add(nameKey);
      }
      return {
        file: { path, format },
        keys: keyColumns.map((column, index) => ({ column, lookupColumn: keyLookupColumns[index]! })),
        columns: lookupColumns.map((lookupColumn, index) => ({ lookupColumn, newColumn: newColumns[index]! }))
      };
    }
    case "appendFile": {
      const source = value("appendSource");
      if (source === "variable") {
        const variable = value("appendVariable");
        if (!variable) throw new TypeError("Enter the name of a live dataframe to append.");
        validatePivotLongerOutputName(variable, "Live dataframe variable name");
        return { variable };
      }
      if (source !== "file") throw new TypeError("Choose a file or live dataframe to append.");
      const path = value("appendFilePath");
      const format = LOOKUP_FILE_FORMATS.find((candidate) => candidate === value("appendFileFormat"));
      if (!path || !format) throw new TypeError("Choose a file to append first.");
      if (!isLookupFilePath(path, format)) {
        throw new TypeError("Append rows requires a CSV, TSV, Parquet, or JSON Lines file with a matching extension.");
      }
      return { file: { path, format } };
    }
    case "joinTables": {
      const joinType = value("joinType");
      if (
        joinType !== "inner" &&
        joinType !== "left" &&
        joinType !== "right" &&
        joinType !== "full" &&
        joinType !== "semi" &&
        joinType !== "anti"
      ) {
        throw new TypeError("Choose a join type.");
      }
      const source = value("joinSource");
      let sourceParams: { file: { path: string; format: (typeof LOOKUP_FILE_FORMATS)[number] } } | { variable: string };
      if (source === "variable") {
        const variable = value("joinVariable");
        if (!variable) throw new TypeError("Enter the name of a live dataframe to join.");
        validatePivotLongerOutputName(variable, "Live dataframe variable name");
        sourceParams = { variable };
      } else if (source === "file") {
        const path = value("joinFilePath");
        const format = LOOKUP_FILE_FORMATS.find((candidate) => candidate === value("joinFileFormat"));
        if (!path || !format) throw new TypeError("Choose a file to join first.");
        if (!isLookupFilePath(path, format)) {
          throw new TypeError(
            "Join tables requires a CSV, TSV, Parquet, or JSON Lines file with a matching extension."
          );
        }
        sourceParams = { file: { path, format } };
      } else {
        throw new TypeError("Choose a file or live dataframe to join.");
      }
      const keyIds = form.getAll("joinKeyColumn").map(String);
      const rightKeyNames = form.getAll("joinKeyRightColumn").map(String);
      if (keyIds.length < 1 || keyIds.length > MAX_LOOKUP_KEYS || rightKeyNames.length !== keyIds.length) {
        throw new TypeError(`Join tables requires 1 to ${MAX_LOOKUP_KEYS} key pairs.`);
      }
      if (rightKeyNames.some((name) => name === "")) throw new TypeError("Choose a right column for every join key.");
      const keys = keyIds.map((id, index) => {
        const sourceColumn = availableColumns.find((candidate) => candidate.id === id);
        if (!sourceColumn) throw new TypeError("Choose a column to use as a join key.");
        if (!LOOKUP_KEY_TYPES.has(sourceColumn.type)) {
          throw new TypeError(
            `Join tables can match text, integer, Boolean, or date keys, not ${sourceColumn.type} column ${sourceColumn.name}.`
          );
        }
        validatePivotLongerOutputName(rightKeyNames[index]!, `Right key ${index + 1}`);
        return { column: referenceForId(id, availableColumns), rightColumn: rightKeyNames[index]! };
      });
      if (new Set(keys.map((key) => key.column.id)).size !== keys.length) {
        throw new TypeError("Join tables requires distinct key columns.");
      }
      if (new Set(keys.map((key) => key.rightColumn)).size !== keys.length) {
        throw new TypeError("Join tables requires distinct right key columns.");
      }
      if (joinType === "semi" || joinType === "anti") {
        return { joinType, ...sourceParams, keys, columns: [] };
      }
      const outputRightNames = form.getAll("joinOutputColumn").map(String);
      const newColumnNames = form.getAll("joinOutputName").map(String);
      if (
        outputRightNames.length > MAX_LOOKUP_OUTPUTS ||
        outputRightNames.length !== newColumnNames.length ||
        outputRightNames.some((name) => name === "")
      ) {
        throw new TypeError(`Join tables can add up to ${MAX_LOOKUP_OUTPUTS} complete outputs.`);
      }
      if (new Set(outputRightNames).size !== outputRightNames.length) {
        throw new TypeError("Join tables can add each right column only once.");
      }
      const existing = new Map(
        availableColumns.map((column) => [portablePivotLongerNameKey(column.name), column.name])
      );
      const added = new Set<string>();
      const columns = outputRightNames.map((rightColumn, index) => {
        const newColumn = newColumnNames[index]!;
        validatePivotLongerOutputName(rightColumn, `Right column ${index + 1}`);
        validatePivotLongerOutputName(newColumn, `New column ${index + 1}`);
        if (newColumn.toLowerCase().startsWith("__open_wrangler_internal_row_id_")) {
          throw new TypeError(
            "Open Wrangler's reserved private row-identity prefix may not be used as an output name."
          );
        }
        const nameKey = portablePivotLongerNameKey(newColumn);
        const taken = existing.get(nameKey);
        if (taken !== undefined) {
          throw new TypeError(`The data already has a column named ${taken}. Rename new column ${index + 1}.`);
        }
        if (added.has(nameKey)) throw new TypeError("Give each new joined column a different name.");
        added.add(nameKey);
        return { rightColumn, newColumn };
      });
      return { joinType, ...sourceParams, keys, columns };
    }
    case "pivotWider": {
      const namesFrom = columnReference("namesFrom");
      const valuesFrom = columnReference("valuesFrom");
      if (namesFrom.id === valuesFrom.id) {
        throw new TypeError("Pivot wider requires distinct names-from and values-from columns.");
      }
      const keyValues = form.getAll("pivotWiderKey").map(String);
      const outputNames = form.getAll("pivotWiderName").map(String);
      if (keyValues.length < 2 || keyValues.length > 64 || keyValues.length !== outputNames.length) {
        throw new TypeError("Pivot wider requires 2 to 64 complete ordered outputs.");
      }
      const removed = new Set([namesFrom.id, valuesFrom.id]);
      const existing = new Set(
        availableColumns
          .filter((column) => !removed.has(column.id))
          .map((column) => portablePivotWiderNameKey(column.name))
      );
      const nameKeys: string[] = [];
      const outputs = keyValues.map((keyValue, index) => {
        const name = outputNames[index]!;
        validatePivotWiderOutputName(name, `Pivot wider output ${index + 1} name`);
        const nameKey = portablePivotWiderNameKey(name);
        if (existing.has(nameKey))
          throw new TypeError("Pivot-wider output names must not collide with retained columns.");
        nameKeys.push(nameKey);
        const key = {
          kind: "typedSelection" as const,
          version: 1 as const,
          columnType: "string" as const,
          cell: { kind: "string" as const, raw: keyValue, display: keyValue, isNull: false, isNaN: false }
        };
        pivotWiderKeyValue(key);
        return { key, name };
      });
      if (new Set(keyValues).size !== keyValues.length || new Set(nameKeys).size !== nameKeys.length) {
        throw new TypeError("Pivot wider requires unique typed keys and portable output names.");
      }
      if (availableColumns.length - 2 + outputs.length > MAX_PIVOT_WIDER_COLUMNS) {
        throw new TypeError(`Pivot wider cannot create more than ${MAX_PIVOT_WIDER_COLUMNS.toLocaleString()} columns.`);
      }
      return { namesFrom, valuesFrom, outputs };
    }
    case "extractRegexGroup": {
      const pattern = value("pattern");
      const group = Number(value("group"));
      portableRegexContract(pattern, group);
      validatePortableRegexOutputName(value("newColumn"));
      return {
        column: columnReference("column"),
        pattern,
        group,
        newColumn: value("newColumn")
      };
    }
    case "capitalizeText":
    case "lowerText":
    case "upperText": {
      const columns = bulkColumnReferences("columns", "Text transform");
      const params: Record<string, unknown> = { columns };
      optionalSingleOutput(params, columns);
      return params;
    }
    case "minMaxScale":
    case "floorNumber":
    case "ceilNumber": {
      const params: Record<string, unknown> = { column: columnReference("column") };
      optional(params, "newColumn");
      return params;
    }
    case "roundNumber": {
      const columns = bulkColumnReferences("columns", "Round numbers");
      const decimals = Number(value("decimals"));
      if (!Number.isInteger(decimals)) throw new Error("Round number requires whole decimal places.");
      const params: Record<string, unknown> = { columns, decimals };
      optionalSingleOutput(params, columns);
      return params;
    }
    case "formatDatetime": {
      const params: Record<string, unknown> = { column: columnReference("column"), format: value("format") };
      optional(params, "newColumn");
      return params;
    }
    case "extractDatetimePart": {
      if (!["year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"].includes(value("part")))
        throw new Error("Choose a supported datetime part.");
      const params: Record<string, unknown> = { column: columnReference("column"), part: value("part") };
      optional(params, "newColumn");
      return params;
    }
    case "truncateDatetime": {
      if (!["year", "month", "week", "day", "hour", "minute"].includes(value("part")))
        throw new Error("Choose a supported truncation boundary.");
      const params: Record<string, unknown> = { column: columnReference("column"), part: value("part") };
      optional(params, "newColumn");
      return params;
    }
    case "dateDiff": {
      if (!["day", "hour", "second"].includes(value("unit")))
        throw new Error("Choose days, hours, or seconds for the difference.");
      const startColumn = columnReference("startColumn");
      const endColumn = columnReference("endColumn");
      if (startColumn.id === endColumn.id) throw new Error("Choose two distinct date or datetime columns.");
      return {
        startColumn,
        endColumn,
        unit: value("unit"),
        newColumn: value("newColumn")
      };
    }
    case "dateAdd": {
      const amount = Number(value("amount"));
      if (!Number.isInteger(amount) || amount < -1_000_000 || amount > 1_000_000)
        throw new Error("Enter a whole-number date shift from -1,000,000 to 1,000,000.");
      if (!["year", "quarter", "month", "week", "day", "hour", "minute", "second"].includes(value("unit")))
        throw new Error("Choose a supported date or clock unit.");
      const params: Record<string, unknown> = {
        column: columnReference("column"),
        amount,
        unit: value("unit")
      };
      optional(params, "newColumn");
      return params;
    }
    case "convertTimezone": {
      const timezone = value("timezone");
      if (!/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone) || timezone.length > 255)
        throw new Error("Enter a valid IANA timezone name such as UTC or Europe/Paris.");
      const params: Record<string, unknown> = { column: columnReference("column"), timezone };
      optional(params, "newColumn");
      return params;
    }
    case "windowFunction": {
      const functionName = value("function");
      const functions = [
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
      ];
      if (!functions.includes(functionName)) throw new Error("Choose a supported window function.");
      const partitionBy = columnReferences("partitionBy");
      if (partitionBy.length > 8) throw new Error("Window functions support at most 8 partition columns.");
      const orderColumns = form.getAll("windowOrderColumn").map(String);
      const orderDirections = form.getAll("windowOrderDirection").map(String);
      const orderNulls = form.getAll("windowOrderNulls").map(String);
      if (orderColumns.length > 8) throw new Error("Window functions support at most 8 order columns.");
      if (orderColumns.length !== orderDirections.length || orderColumns.length !== orderNulls.length) {
        throw new Error("Window ordering rules are incomplete.");
      }
      const orderBy = orderColumns.map((id, index) => ({
        column: referenceForId(id, availableColumns),
        direction: orderDirections[index],
        nulls: orderNulls[index]
      }));
      const ranking = functionName === "row_number" || functionName === "rank" || functionName === "dense_rank";
      const params: Record<string, unknown> = {
        function: functionName,
        partitionBy,
        orderBy
      };
      if (!ranking) {
        const column = columnReference("column");
        const columnType = availableColumns.find((candidate) => candidate.id === column.id)?.type;
        const numericFunctions = [
          "cumsum",
          "cummean",
          "cummin",
          "cummax",
          "rolling_mean",
          "rolling_sum",
          "pct_change",
          "percent_of_group"
        ];
        if (numericFunctions.includes(functionName) && !columnType) {
          throw new Error("The selected window value column is no longer available.");
        }
        if (
          numericFunctions.includes(functionName) &&
          columnType !== undefined &&
          !["integer", "float", "decimal"].includes(columnType)
        ) {
          throw new Error("This window function requires a numeric column.");
        }
        params.column = column;
      }
      if (functionName === "lag" || functionName === "lead") {
        const offset = Number(value("offset"));
        if (!Number.isInteger(offset) || offset < 1 || offset > 1_000_000) {
          throw new Error("Enter a whole-number window offset from 1 to 1,000,000.");
        }
        params.offset = offset;
      }
      if (functionName === "rolling_mean" || functionName === "rolling_sum") {
        const window = Number(value("window"));
        if (!Number.isInteger(window) || window < 1 || window > 1_000_000) {
          throw new Error("Enter a whole-number rolling window from 1 to 1,000,000.");
        }
        params.window = window;
      }
      const newColumn = value("newColumn");
      if (newColumn.length === 0) throw new Error("Window functions require a new column name.");
      params.newColumn = newColumn;
      return params;
    }
    case "groupBy": {
      const columns = form.getAll("aggregationColumn").map(String);
      const operations = form.getAll("aggregationOperation").map(String);
      const aliases = form.getAll("aggregationAlias").map(String);
      if (columns.length === 0 || columns.length !== operations.length || columns.length !== aliases.length) {
        throw new Error("Group by requires at least one complete compatible aggregation.");
      }
      return {
        keys: requiredColumnReferences("keys", "Group by"),
        aggregations: columns.map((id, index) => ({
          column: referenceForId(id, availableColumns),
          operation: operations[index],
          alias: aliases[index]
        }))
      };
    }
    case "byExample": {
      const examplesJson = value("examples");
      rejectUnsafeIntegerJsonTokens(examplesJson);
      let examples: unknown;
      try {
        examples = JSON.parse(examplesJson);
      } catch {
        throw new Error("Examples must be valid JSON.");
      }
      if (!Array.isArray(examples)) throw new Error("Examples JSON must be an array.");
      const sourceColumns = requiredColumnReferences("sourceColumns", "By-example");
      if (sourceColumns.length > 16) throw new Error("By-example supports at most 16 source columns.");
      if (examples.length < 2 || examples.length > 64) {
        throw new Error("By-example requires between 2 and 64 examples.");
      }
      for (const [index, example] of examples.entries()) {
        if (
          typeof example !== "object" ||
          example === null ||
          Array.isArray(example) ||
          !("inputs" in example) ||
          !Array.isArray(example.inputs) ||
          example.inputs.length !== sourceColumns.length ||
          !("output" in example)
        ) {
          throw new Error(
            `Example ${index + 1} inputs must be an array with ${sourceColumns.length} values in source-column order.`
          );
        }
        if (!example.inputs.every(isSafeByExampleScalar) || !isSafeByExampleScalar(example.output)) {
          throw new Error(
            `Example ${index + 1} values must be portable JSON scalars; negative zero is not supported and integer values must stay within JavaScript's exact safe range.`
          );
        }
      }
      return { sourceColumns, newColumn: value("newColumn"), examples };
    }
    case "sliceRows": {
      const mode = value("mode");
      if (mode !== "first" && mode !== "last" && mode !== "random") {
        throw new TypeError("Slice rows requires a first, last, or random mode.");
      }
      const parseCount = () => {
        const raw = value("count");
        const count = Number(raw);
        if (raw === "" || !Number.isSafeInteger(count) || count < 0) {
          throw new TypeError("Slice rows requires a non-negative whole-row count.");
        }
        return count;
      };
      if (mode !== "random") {
        return { mode, count: parseCount() };
      }
      const sampleBy = value("sampleBy") || (form.has("percentage") ? "percentage" : "count");
      if (sampleBy !== "count" && sampleBy !== "percentage") {
        throw new TypeError("Choose whether to sample by row count or percentage.");
      }
      const rawSeed = value("seed");
      const seed = Number(rawSeed);
      if (rawSeed === "" || !Number.isInteger(seed) || seed < 0 || seed > 2147483647) {
        throw new TypeError("Slice rows requires a seed from 0 to 2147483647.");
      }
      const params: Record<string, unknown> = { mode, seed };
      if (sampleBy === "percentage") {
        const percentage = Number(value("percentage"));
        if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
          throw new TypeError("Slice rows percentage must be greater than 0 and at most 100.");
        }
        params.percentage = percentage;
      } else {
        params.count = parseCount();
      }
      const stratifyId = value("stratifyColumn");
      if (stratifyId !== "") {
        const stratifyColumn = referenceForId(stratifyId, availableColumns);
        const column = availableColumns.find((candidate) => candidate.id === stratifyColumn.id);
        if (!column || !orderedColumnTypes.has(column.type)) {
          throw new TypeError("Choose an orderable scalar column to stratify the sample.");
        }
        params.stratifyColumn = stratifyColumn;
      }
      return params;
    }
    case "combineColumns": {
      const columns = columnReferences("columns");
      if (columns.length < 2 || columns.length > 16) {
        throw new TypeError("Combine columns requires 2 to 16 text columns.");
      }
      if (new Set(columns.map((column) => column.id)).size !== columns.length) {
        throw new TypeError("Combine columns requires distinct input columns.");
      }
      for (const reference of columns) {
        const column = availableColumns.find((candidate) => candidate.id === reference.id);
        if (!column || !textColumnTypes.has(column.type)) {
          throw new TypeError("Combine columns can join only text columns.");
        }
      }
      const delimiter = value("delimiter");
      if (delimiter.length === 0) throw new TypeError("Combine columns requires a delimiter.");
      const nullHandling = value("nullHandling");
      if (nullHandling !== "skipNulls" && nullHandling !== "propagateNull" && nullHandling !== "emptyString") {
        throw new TypeError("Choose how combine columns handles missing values.");
      }
      const newColumn = value("newColumn");
      if (newColumn.length === 0) throw new TypeError("Combine columns requires a new column name.");
      return { columns, delimiter, nullHandling, newColumn };
    }
    case "binColumn": {
      const column = columnReference("column");
      const input = availableColumns.find((candidate) => candidate.id === column.id);
      if (!input || !["integer", "float", "decimal"].includes(input.type)) {
        throw new TypeError("Bin values requires a numeric column.");
      }
      const method = value("method");
      const newColumn = value("newColumn");
      if (newColumn === "") throw new TypeError("Bin values requires a new column name.");
      if (availableColumns.some((candidate) => candidate.name.toLowerCase() === newColumn.toLowerCase())) {
        throw new TypeError("Bin values output name collides with an existing column.");
      }
      const params: Record<string, unknown> = { column, method, newColumn };
      if (method === "equalWidth") {
        const raw = value("binCount");
        const binCount = Number(raw);
        if (raw === "" || !Number.isInteger(binCount) || binCount < 2 || binCount > 64) {
          throw new TypeError("Equal-width bins require a whole count from 2 to 64.");
        }
        params.binCount = binCount;
      } else if (method === "quantile") {
        const quantile = value("quantile");
        if (quantile !== "quartiles" && quantile !== "deciles") {
          throw new TypeError("Choose quartiles or deciles for quantile bins.");
        }
        params.quantile = quantile;
      } else if (method === "custom") {
        const raw = value("thresholds").trim();
        if (raw === "") throw new TypeError("Custom bins require at least one threshold.");
        const thresholds = raw
          .split(/[,\s]+/u)
          .filter(Boolean)
          .map(Number);
        if (
          thresholds.length < 1 ||
          thresholds.length > 64 ||
          thresholds.some((threshold) => !Number.isFinite(threshold))
        ) {
          throw new TypeError("Custom bins require 1 to 64 finite numeric thresholds.");
        }
        if (thresholds.some((threshold, index) => index > 0 && !(thresholds[index - 1]! < threshold))) {
          throw new TypeError("Custom thresholds must be strictly ascending.");
        }
        params.thresholds = thresholds;
      } else {
        throw new TypeError("Choose an equal-width, quantile, or custom binning method.");
      }
      return params;
    }
    case "customCode":
      return { code: value("code") };
    case "sqlQuery": {
      const query = value("query");
      const error = sqlQueryError(query);
      if (error) throw new Error(error);
      return { query };
    }
    default:
      return unsupportedOperationKind(kind);
  }
}

export function columnReferenceId(value: unknown): string | undefined {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
    ? value.id
    : undefined;
}

function referenceForId(id: string, columns: readonly ColumnSchema[]): ColumnReference {
  const column = columns.find((candidate) => candidate.id === id);
  if (!column) throw new Error("The selected column is no longer available.");
  return { id: column.id, name: column.name };
}

function isSafeByExampleScalar(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    !Object.is(value, -0) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

function rejectUnsafeIntegerJsonTokens(source: string): void {
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character !== "-" && (character < "0" || character > "9")) continue;
    const match = source.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u);
    if (!match) continue;
    const token = match[0];
    const numeric = Number(token);
    if (Number.isFinite(numeric) && Number.isInteger(numeric) && !Number.isSafeInteger(numeric)) {
      throw new Error(
        `Integer token ${token} is outside JavaScript's exact safe range; use smaller examples to synthesize the same operation.`
      );
    }
    index += token.length - 1;
  }
}

function unsupportedOperationKind(kind: never): never {
  throw new Error(`Unsupported operation kind: ${String(kind)}`);
}
