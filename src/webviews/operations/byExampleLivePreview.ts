import { byExampleProgramSummaryTokens, type ByExampleSummaryToken } from "../../shared/byExampleSummary";
import type {
  ByExampleProgram,
  ColumnReference,
  ColumnSchema,
  DataBackend,
  JsonScalar,
  RLibrary
} from "../../shared/protocol";
import {
  byExampleInputMode,
  type ByExampleOutputType,
  type ByExampleParsedExample,
  type ByExampleRowState,
  type ByExampleSampleRow
} from "./byExampleModel";

const DELIMITERS = [" ", "-", "_", "/", ".", ",", ":"] as const;
const REGEX_PATTERNS = ["(\\d+)", "([A-Za-z]+)", "([A-Za-z0-9]+)"] as const;
const MAX_PREVIEW_ROWS = 5;

export type ByExamplePreviewStatus = "empty" | "needs-more" | "ready" | "ambiguous" | "no-match";

export interface ByExamplePreviewRow {
  readonly id: string;
  readonly rowNumber: number;
  readonly inputs: readonly JsonScalar[];
  readonly output: JsonScalar;
  readonly isExample: boolean;
}

export interface ByExampleLivePreview {
  readonly status: ByExamplePreviewStatus;
  readonly filledCount: number;
  readonly headline: string;
  readonly detail: string;
  readonly program?: ByExampleProgram;
  readonly ruleTokens?: readonly ByExampleSummaryToken[];
  readonly candidateCount: number;
  readonly equallySimpleCount: number;
  readonly distinguishingSample?: ByExampleSampleRow;
  readonly previewRows: readonly ByExamplePreviewRow[];
  readonly generatedCode?: string;
  readonly engineLabel: string;
}

interface RankedCandidate {
  readonly cost: number;
  readonly key: string;
  readonly program: ByExampleProgram;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0);
}

function valuesEqual(left: JsonScalar, right: JsonScalar): boolean {
  if (typeof left === "boolean" || typeof right === "boolean") {
    return typeof left === "boolean" && typeof right === "boolean" && left === right;
  }
  if (typeof left === "number" && typeof right === "number") {
    return Math.abs(left - right) <= 1e-9;
  }
  return left === right;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());
}

function asciiUpper(text: string): string {
  return text.replace(/[a-z]/gu, (ch) => ch.toUpperCase());
}

function asciiCapitalize(text: string): string {
  if (text.length === 0) return text;
  return asciiUpper(text[0]!) + asciiLower(text.slice(1));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function numericRatio(numerator: number, denominator: number): number | undefined {
  if (denominator === 0) return undefined;
  const ratio = numerator / denominator;
  if (!Number.isFinite(ratio)) return undefined;
  const rounded = Math.round(ratio * 1_000_000) / 1_000_000;
  return Math.abs(rounded * denominator - numerator) <= 1e-9 ? rounded : undefined;
}

function columnRef(column: ColumnSchema): ColumnReference {
  return { id: column.id, name: column.name };
}

function stableProgramKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableProgramKey).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableProgramKey(entryValue)}`).join(",")}}`;
}

export function evaluateByExampleProgram(
  program: ByExampleProgram,
  inputByColumnId: ReadonlyMap<string, JsonScalar>
): JsonScalar | undefined {
  switch (program.kind) {
    case "column":
      return inputByColumnId.has(program.column.id) ? (inputByColumnId.get(program.column.id) ?? null) : undefined;
    case "literal":
      return program.value;
    case "slice": {
      const raw = evaluateByExampleProgram(program.input, inputByColumnId);
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      const text = String(raw);
      return program.stop === undefined || program.stop === null
        ? text.slice(program.start)
        : text.slice(program.start, program.stop);
    }
    case "split": {
      const raw = evaluateByExampleProgram(program.input, inputByColumnId);
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      const parts = String(raw).split(program.delimiter);
      return program.index >= 0 && program.index < parts.length ? parts[program.index]! : null;
    }
    case "concat": {
      const parts: string[] = [];
      for (const part of program.parts) {
        const value = evaluateByExampleProgram(part, inputByColumnId);
        if (value === undefined) return undefined;
        if (value === null) return null;
        parts.push(String(value));
      }
      return parts.join("");
    }
    case "regexExtract": {
      const raw = evaluateByExampleProgram(program.input, inputByColumnId);
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      try {
        const match = new RegExp(program.pattern, "u").exec(String(raw));
        return match && match[program.group] !== undefined ? match[program.group]! : null;
      } catch {
        return undefined;
      }
    }
    case "regexReplace": {
      const raw = evaluateByExampleProgram(program.input, inputByColumnId);
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      try {
        return String(raw).replace(new RegExp(program.pattern, "gu"), () => program.replacement);
      } catch {
        return undefined;
      }
    }
    case "case": {
      const raw = evaluateByExampleProgram(program.input, inputByColumnId);
      if (raw === undefined) return undefined;
      if (raw === null) return null;
      const text = String(raw);
      if (program.style === "lower") return asciiLower(text);
      if (program.style === "upper") return asciiUpper(text);
      return asciiCapitalize(text);
    }
    case "datetimeFormat":
      return undefined;
    case "arithmetic": {
      const left = evaluateByExampleProgram(program.left, inputByColumnId);
      const right = evaluateByExampleProgram(program.right, inputByColumnId);
      if (left === undefined || right === undefined) return undefined;
      if (left === null || right === null) return null;
      if (!isFiniteNumber(left) || !isFiniteNumber(right)) return undefined;
      let result: number;
      if (program.operator === "add") result = left + right;
      else if (program.operator === "subtract") result = left - right;
      else if (program.operator === "multiply") result = left * right;
      else {
        if (right === 0) return undefined;
        result = left / right;
      }
      return Number.isFinite(result) ? result : undefined;
    }
  }
}

function exampleInputMap(
  columns: readonly ColumnSchema[],
  inputs: readonly JsonScalar[]
): ReadonlyMap<string, JsonScalar> {
  const map = new Map<string, JsonScalar>();
  for (const [index, column] of columns.entries()) {
    map.set(column.id, inputs[index] ?? null);
  }
  return map;
}

function programMatchesAll(
  program: ByExampleProgram,
  columns: readonly ColumnSchema[],
  examples: readonly ByExampleParsedExample[]
): boolean {
  for (const example of examples) {
    const result = evaluateByExampleProgram(program, exampleInputMap(columns, example.inputs));
    if (result === undefined || !valuesEqual(result, example.output)) return false;
  }
  return true;
}

function concatLiterals(
  orderedIndices: readonly number[],
  example: ByExampleParsedExample
): readonly string[] | undefined {
  if (example.output === null) return undefined;
  for (const index of orderedIndices) {
    if (example.inputs[index] === null || example.inputs[index] === undefined) return undefined;
  }
  const output = String(example.output);
  let cursor = 0;
  const literals: string[] = [];
  for (const index of orderedIndices) {
    const token = String(example.inputs[index]);
    const position = output.indexOf(token, cursor);
    if (position < 0) return undefined;
    literals.push(output.slice(cursor, position));
    cursor = position + token.length;
  }
  literals.push(output.slice(cursor));
  return literals;
}

function synthesizeCandidates(
  columns: readonly ColumnSchema[],
  examples: readonly ByExampleParsedExample[],
  allowLiteral: boolean
): RankedCandidate[] {
  if (columns.length === 0 || examples.length === 0) return [];
  const candidates = new Map<string, RankedCandidate>();

  const add = (program: ByExampleProgram, cost: number) => {
    if (!programMatchesAll(program, columns, examples)) return;
    const key = stableProgramKey(program);
    const existing = candidates.get(key);
    if (!existing || cost < existing.cost) {
      candidates.set(key, { cost, key, program });
    }
  };

  if (allowLiteral && examples.every((example) => valuesEqual(example.output, examples[0]!.output))) {
    add({ kind: "literal", value: examples[0]!.output }, 1);
  }

  const firstExample = examples[0]!;
  for (const [columnIndex, column] of columns.entries()) {
    const direct: ByExampleProgram = { kind: "column", column: columnRef(column) };
    add(direct, 1);
    for (const style of ["lower", "upper", "capitalize"] as const) {
      add({ kind: "case", style, input: direct }, 2);
    }

    const firstRaw = firstExample.inputs[columnIndex];
    if (firstRaw !== null && firstRaw !== undefined && firstExample.output !== null) {
      const value = String(firstRaw).slice(0, 128);
      const output = String(firstExample.output);
      if (output.length > 0) {
        let searchFrom = 0;
        while (searchFrom <= value.length) {
          const start = value.indexOf(output, searchFrom);
          if (start < 0) break;
          add({ kind: "slice", input: direct, start, stop: start + output.length }, 2);
          searchFrom = start + 1;
        }
      }
    }

    for (const delimiter of DELIMITERS) {
      for (let index = 0; index < 4; index += 1) {
        add({ kind: "split", input: direct, delimiter, index }, 2);
      }
    }

    for (const pattern of REGEX_PATTERNS) {
      add({ kind: "regexExtract", input: direct, pattern, group: 1 }, 3);
    }

    // Common substring replacement
    if (examples.every((example) => example.inputs[columnIndex] !== null && example.output !== null)) {
      const diffs = examples.map((example) => {
        const before = String(example.inputs[columnIndex]);
        const after = String(example.output);
        let prefix = 0;
        while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix += 1;
        let suffix = 0;
        while (
          suffix < Math.min(before.length - prefix, after.length - prefix) &&
          before[before.length - suffix - 1] === after[after.length - suffix - 1]
        ) {
          suffix += 1;
        }
        return [before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)] as const;
      });
      const firstDiff = diffs[0];
      if (
        firstDiff &&
        firstDiff[0].length > 0 &&
        diffs.every(([find, replace]) => find === firstDiff[0] && replace === firstDiff[1])
      ) {
        add(
          {
            kind: "regexReplace",
            input: direct,
            pattern: escapeRegExp(firstDiff[0]),
            replacement: firstDiff[1]
          },
          3
        );
      }
    }

    // Constant arithmetic
    const firstInput = firstExample.inputs[columnIndex];
    const firstOutput = firstExample.output;
    if (isFiniteNumber(firstInput) && isFiniteNumber(firstOutput)) {
      const addDelta = firstOutput - firstInput;
      const subtractDelta = firstInput - firstOutput;
      if (isFiniteNumber(addDelta)) {
        add({ kind: "arithmetic", operator: "add", left: direct, right: { kind: "literal", value: addDelta } }, 2);
      }
      if (isFiniteNumber(subtractDelta)) {
        add(
          { kind: "arithmetic", operator: "subtract", left: direct, right: { kind: "literal", value: subtractDelta } },
          2
        );
      }
      const mulFactor = numericRatio(firstOutput, firstInput);
      if (mulFactor !== undefined) {
        add(
          { kind: "arithmetic", operator: "multiply", left: direct, right: { kind: "literal", value: mulFactor } },
          Number.isInteger(mulFactor) ? 2 : 3
        );
      }
      const divFactor = numericRatio(firstInput, firstOutput);
      if (divFactor !== undefined) {
        add(
          { kind: "arithmetic", operator: "divide", left: direct, right: { kind: "literal", value: divFactor } },
          Number.isInteger(divFactor) ? 2 : 3
        );
      }
    }
  }

  // Two-column arithmetic
  for (let leftIndex = 0; leftIndex < columns.length; leftIndex += 1) {
    for (let rightIndex = 0; rightIndex < columns.length; rightIndex += 1) {
      if (leftIndex === rightIndex) continue;
      const left: ByExampleProgram = { kind: "column", column: columnRef(columns[leftIndex]!) };
      const right: ByExampleProgram = { kind: "column", column: columnRef(columns[rightIndex]!) };
      for (const operator of ["add", "subtract", "multiply", "divide"] as const) {
        add({ kind: "arithmetic", operator, left, right }, 2);
      }
    }
  }

  // Two-column concatenation (plus 3-column when <= 6 columns selected)
  const addConcat = (orderedIndices: readonly number[]) => {
    const literalSets = examples.map((example) => concatLiterals(orderedIndices, example));
    const first = literalSets[0];
    if (!first) return;
    if (literalSets.some((set) => !set || set.length !== first.length || set.some((item, i) => item !== first[i]))) {
      return;
    }
    const parts: ByExampleProgram[] = [];
    for (const [position, columnIndex] of orderedIndices.entries()) {
      if (first[position]) parts.push({ kind: "literal", value: first[position]! });
      parts.push({ kind: "column", column: columnRef(columns[columnIndex]!) });
    }
    if (first.at(-1)) parts.push({ kind: "literal", value: first.at(-1)! });
    if (parts.length > 0) add({ kind: "concat", parts: [parts[0]!, ...parts.slice(1)] }, 1 + parts.length);
  };

  for (let i = 0; i < columns.length; i += 1) {
    for (let j = 0; j < columns.length; j += 1) {
      if (i === j) continue;
      addConcat([i, j]);
      if (columns.length <= 6) {
        for (let k = 0; k < columns.length; k += 1) {
          if (k === i || k === j) continue;
          addConcat([i, j, k]);
        }
      }
    }
  }

  return Array.from(candidates.values()).sort((left, right) => {
    if (left.cost !== right.cost) return left.cost - right.cost;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
}

function pyQuote(value: string): string {
  return `'${value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'").replace(/\n/gu, "\\n").replace(/\r/gu, "\\r")}'`;
}

function rQuote(value: string): string {
  return JSON.stringify(value);
}

function sqlQuote(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function sqlIdent(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function rIdent(name: string): string {
  return /^[A-Za-z.][A-Za-z0-9._]*$/u.test(name) ? name : `\`${name.replace(/\\/gu, "\\\\").replace(/`/gu, "\\`")}\``;
}

const ARITHMETIC_OPERATOR = { add: "+", subtract: "-", multiply: "*", divide: "/" } as const;

function isStringProgram(program: ByExampleProgram, stringColumnIds?: ReadonlySet<string>): boolean {
  if (program.kind === "column") return Boolean(stringColumnIds?.has(program.column.id));
  if (program.kind === "literal") return typeof program.value === "string";
  return program.kind !== "arithmetic";
}

function emitPolarsExpr(program: ByExampleProgram, stringColumnIds?: ReadonlySet<string>): string {
  const strInput = (node: ByExampleProgram): string => {
    const rendered = emitPolarsExpr(node, stringColumnIds);
    return isStringProgram(node, stringColumnIds) ? rendered : `${rendered}.cast(pl.String)`;
  };
  switch (program.kind) {
    case "column":
      return `pl.col(${pyQuote(program.column.name)})`;
    case "literal":
      return program.value === null
        ? "pl.lit(None)"
        : typeof program.value === "string"
          ? `pl.lit(${pyQuote(program.value)})`
          : typeof program.value === "boolean"
            ? `pl.lit(${program.value ? "True" : "False"})`
            : `pl.lit(${program.value})`;
    case "slice": {
      const length =
        program.stop === undefined || program.stop === null ? "" : `, ${Math.max(0, program.stop - program.start)}`;
      return `${strInput(program.input)}.str.slice(${program.start}${length})`;
    }
    case "split":
      return `${strInput(program.input)}.str.split(${pyQuote(program.delimiter)}).list.get(${program.index}, null_on_oob=True)`;
    case "concat":
      return `pl.concat_str([${program.parts.map((part) => (part.kind === "literal" ? emitPolarsExpr(part, stringColumnIds) : strInput(part))).join(", ")}])`;
    case "regexExtract":
      return `${strInput(program.input)}.str.extract(${pyQuote(program.pattern)}, ${program.group})`;
    case "regexReplace":
      return `${strInput(program.input)}.str.replace_all(${pyQuote(program.pattern)}, ${pyQuote(program.replacement)})`;
    case "case": {
      const value = strInput(program.input);
      if (program.style === "lower") return `${value}.str.to_lowercase()`;
      if (program.style === "upper") return `${value}.str.to_uppercase()`;
      return `(${value}.str.slice(0, 1).str.to_uppercase() + ${value}.str.slice(1).str.to_lowercase())`;
    }
    case "datetimeFormat":
      return `${strInput(program.input)}.str.strptime(pl.Datetime, ${pyQuote(program.inputFormat)}).dt.strftime(${pyQuote(program.outputFormat)})`;
    case "arithmetic": {
      const right =
        program.right.kind === "literal" && typeof program.right.value === "number"
          ? String(program.right.value)
          : emitPolarsExpr(program.right, stringColumnIds);
      return `(${emitPolarsExpr(program.left, stringColumnIds)} ${ARITHMETIC_OPERATOR[program.operator]} ${right})`;
    }
  }
}

function emitPandasExpr(program: ByExampleProgram, stringColumnIds?: ReadonlySet<string>): string {
  const strInput = (node: ByExampleProgram): string => {
    const rendered = emitPandasExpr(node, stringColumnIds);
    return isStringProgram(node, stringColumnIds) ? rendered : `${rendered}.astype("string")`;
  };
  switch (program.kind) {
    case "column":
      return `df[${pyQuote(program.column.name)}]`;
    case "literal":
      return program.value === null
        ? "None"
        : typeof program.value === "string"
          ? pyQuote(program.value)
          : typeof program.value === "boolean"
            ? program.value
              ? "True"
              : "False"
            : String(program.value);
    case "slice": {
      const stop = program.stop === undefined || program.stop === null ? "" : `, ${program.stop}`;
      return `${strInput(program.input)}.str.slice(${program.start}${stop})`;
    }
    case "split":
      return `${strInput(program.input)}.str.split(${pyQuote(program.delimiter)}).str[${program.index}]`;
    case "concat":
      return program.parts
        .map((part) => (part.kind === "literal" ? emitPandasExpr(part, stringColumnIds) : strInput(part)))
        .join(" + ");
    case "regexExtract":
      return `${strInput(program.input)}.str.extract(${pyQuote(program.pattern)}, expand=False)`;
    case "regexReplace":
      return `${strInput(program.input)}.str.replace(${pyQuote(program.pattern)}, ${pyQuote(program.replacement)}, regex=True)`;
    case "case":
      return `${strInput(program.input)}.str.${program.style}()`;
    case "datetimeFormat":
      return `pd.to_datetime(${emitPandasExpr(program.input, stringColumnIds)}, format=${pyQuote(program.inputFormat)}).dt.strftime(${pyQuote(program.outputFormat)})`;
    case "arithmetic":
      return `${emitPandasExpr(program.left, stringColumnIds)} ${ARITHMETIC_OPERATOR[program.operator]} ${emitPandasExpr(program.right, stringColumnIds)}`;
  }
}

function emitDuckDbExpr(program: ByExampleProgram, stringColumnIds?: ReadonlySet<string>): string {
  const strInput = (node: ByExampleProgram): string => {
    const rendered = emitDuckDbExpr(node, stringColumnIds);
    return isStringProgram(node, stringColumnIds) ? rendered : `CAST(${rendered} AS VARCHAR)`;
  };
  switch (program.kind) {
    case "column":
      return sqlIdent(program.column.name);
    case "literal":
      return program.value === null
        ? "NULL"
        : typeof program.value === "string"
          ? sqlQuote(program.value)
          : typeof program.value === "boolean"
            ? program.value
              ? "TRUE"
              : "FALSE"
            : String(program.value);
    case "slice": {
      const start = program.start + 1;
      const length =
        program.stop === undefined || program.stop === null ? "" : `, ${Math.max(0, program.stop - program.start)}`;
      return `substr(${strInput(program.input)}, ${start}${length})`;
    }
    case "split":
      return `list_extract(str_split(${strInput(program.input)}, ${sqlQuote(program.delimiter)}), ${program.index + 1})`;
    case "concat":
      return program.parts.map((part) => emitDuckDbExpr(part, stringColumnIds)).join(" || ");
    case "regexExtract":
      return `regexp_extract(${strInput(program.input)}, ${sqlQuote(program.pattern)}, ${program.group})`;
    case "regexReplace":
      return `regexp_replace(${strInput(program.input)}, ${sqlQuote(program.pattern)}, ${sqlQuote(program.replacement)}, 'g')`;
    case "case": {
      const fn = program.style === "lower" ? "lower" : program.style === "upper" ? "upper" : "upper";
      const input = strInput(program.input);
      return program.style === "capitalize"
        ? `upper(substr(${input}, 1, 1)) || lower(substr(${input}, 2))`
        : `${fn}(${input})`;
    }
    case "datetimeFormat":
      return `strftime(strptime(${strInput(program.input)}, ${sqlQuote(program.inputFormat)}), ${sqlQuote(program.outputFormat)})`;
    case "arithmetic":
      return `(${emitDuckDbExpr(program.left, stringColumnIds)} ${ARITHMETIC_OPERATOR[program.operator]} ${emitDuckDbExpr(program.right, stringColumnIds)})`;
  }
}

function emitRExpr(program: ByExampleProgram, bareColumn: boolean, stringColumnIds?: ReadonlySet<string>): string {
  const strInput = (node: ByExampleProgram): string => {
    const rendered = emitRExpr(node, bareColumn, stringColumnIds);
    return isStringProgram(node, stringColumnIds) ? rendered : `as.character(${rendered})`;
  };
  switch (program.kind) {
    case "column":
      return bareColumn ? rIdent(program.column.name) : `df[[${rQuote(program.column.name)}]]`;
    case "literal":
      return program.value === null
        ? "NA"
        : typeof program.value === "string"
          ? rQuote(program.value)
          : typeof program.value === "boolean"
            ? program.value
              ? "TRUE"
              : "FALSE"
            : String(program.value);
    case "slice": {
      const input = strInput(program.input);
      if (program.stop === undefined || program.stop === null) {
        return `substring(${input}, ${program.start + 1}L)`;
      }
      return `substr(${input}, ${program.start + 1}L, ${program.stop}L)`;
    }
    case "split":
      return `vapply(strsplit(${strInput(program.input)}, ${rQuote(program.delimiter)}, fixed = TRUE), function(p) if (length(p) >= ${program.index + 1}L) p[[${program.index + 1}L]] else NA_character_, character(1L))`;
    case "concat":
      return `paste0(${program.parts.map((part) => emitRExpr(part, bareColumn, stringColumnIds)).join(", ")})`;
    case "regexExtract": {
      const input = strInput(program.input);
      const back = program.group > 0 ? `\\\\${program.group}` : "\\\\0";
      return `ifelse(grepl(${rQuote(program.pattern)}, ${input}, perl = TRUE), sub(${rQuote(`.*?${program.pattern}.*`)}, "${back}", ${input}, perl = TRUE), NA_character_)`;
    }
    case "regexReplace":
      return `gsub(${rQuote(program.pattern)}, ${rQuote(program.replacement)}, ${strInput(program.input)}, perl = TRUE)`;
    case "case": {
      const input = strInput(program.input);
      if (program.style === "lower") return `tolower(${input})`;
      if (program.style === "upper") return `toupper(${input})`;
      return `paste0(toupper(substr(${input}, 1L, 1L)), tolower(substring(${input}, 2L)))`;
    }
    case "datetimeFormat":
      return `format(as.POSIXct(${emitRExpr(program.input, bareColumn, stringColumnIds)}, format = ${rQuote(program.inputFormat)}), ${rQuote(program.outputFormat)})`;
    case "arithmetic":
      return `${emitRExpr(program.left, bareColumn, stringColumnIds)} ${ARITHMETIC_OPERATOR[program.operator]} ${emitRExpr(program.right, bareColumn, stringColumnIds)}`;
  }
}

export function formatByExampleEngineLabel(backend: DataBackend | undefined, rLibrary: RLibrary | undefined): string {
  if (backend === "polars") return "Python · Polars";
  if (backend === "duckdb") return "Python · DuckDB";
  if (backend === "r") return `R · ${rLibrary ?? "base"}`;
  return "Python · Pandas";
}

export function emitByExampleCodeSnippet(
  program: ByExampleProgram,
  newColumn: string,
  backend: DataBackend | undefined,
  rLibrary: RLibrary | undefined,
  stringColumnIds?: ReadonlySet<string>
): string {
  const target = newColumn.trim() || "example_result";
  if (backend === "polars") {
    return `df = df.with_columns(${emitPolarsExpr(program, stringColumnIds)}.alias(${pyQuote(target)}))`;
  }
  if (backend === "duckdb") {
    return `df = df.select(${pyQuote(`*, ${emitDuckDbExpr(program, stringColumnIds)} AS ${sqlIdent(target)}`)})`;
  }
  if (backend === "r") {
    const lib = rLibrary ?? "base";
    if (lib === "dplyr") {
      return `df <- dplyr::mutate(df, ${rIdent(target)} = ${emitRExpr(program, true, stringColumnIds)})`;
    }
    if (lib === "data.table") {
      return `df[, ${rIdent(target)} := ${emitRExpr(program, true, stringColumnIds)}]`;
    }
    if (lib === "collapse") {
      return `df <- collapse::fmutate(df, ${rIdent(target)} = ${emitRExpr(program, true, stringColumnIds)})`;
    }
    return `df[[${rQuote(target)}]] <- ${emitRExpr(program, false, stringColumnIds)}`;
  }
  return `df[${pyQuote(target)}] = ${emitPandasExpr(program, stringColumnIds)}`;
}

function parseLiveCellScalar(
  text: string,
  isNull: boolean,
  originalValue: JsonScalar | undefined,
  mode: "text" | "number" | "boolean",
  columnType?: ColumnSchema["type"]
): { ok: true; value: JsonScalar; filled: boolean } | { ok: false } {
  if (isNull) return { ok: true, value: null, filled: true };
  if (originalValue !== undefined) return { ok: true, value: originalValue, filled: true };
  if (mode === "text") return { ok: true, value: text, filled: text.length > 0 };
  if (mode === "boolean") {
    if (text === "true") return { ok: true, value: true, filled: true };
    if (text === "false") return { ok: true, value: false, filled: true };
    return { ok: false };
  }
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isFiniteNumber(parsed)) return { ok: false };
    if (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) return { ok: false };
    if (columnType === "integer" && !Number.isInteger(parsed)) return { ok: false };
    return { ok: true, value: parsed, filled: true };
  } catch {
    return { ok: false };
  }
}

function extractFilledExamples(
  rows: readonly ByExampleRowState[],
  columns: readonly ColumnSchema[],
  outputType: ByExampleOutputType
): ByExampleParsedExample[] {
  const filled: ByExampleParsedExample[] = [];
  for (const row of rows) {
    const out = parseLiveCellScalar(row.output.text, row.output.isNull, row.output.originalValue, outputType);
    if (!out.ok || !out.filled) continue;
    const inputs: JsonScalar[] = [];
    let inputsValid = true;
    for (const [index, column] of columns.entries()) {
      const cell = row.inputs[index];
      if (!cell) {
        inputsValid = false;
        break;
      }
      const parsed = parseLiveCellScalar(
        cell.text,
        cell.isNull,
        cell.originalValue,
        byExampleInputMode(column.type),
        column.type
      );
      if (!parsed.ok) {
        inputsValid = false;
        break;
      }
      inputs.push(parsed.value);
    }
    if (inputsValid) filled.push({ inputs, output: out.value });
  }
  return filled;
}

function inputsKey(inputs: readonly JsonScalar[]): string {
  return JSON.stringify(inputs);
}

function buildPreviewRows(
  program: ByExampleProgram,
  columns: readonly ColumnSchema[],
  examples: readonly ByExampleParsedExample[],
  sampleRows: readonly ByExampleSampleRow[]
): ByExamplePreviewRow[] {
  const exampleKeys = new Set(examples.map((example) => inputsKey(example.inputs)));
  const unseen: ByExamplePreviewRow[] = [];
  const seen: ByExamplePreviewRow[] = [];

  for (const sample of sampleRows) {
    if (!columns.every((column) => sample.values.has(column.id))) continue;
    const inputs = columns.map((column) => sample.values.get(column.id) ?? null);
    const output = evaluateByExampleProgram(program, exampleInputMap(columns, inputs));
    if (output === undefined) continue;
    const entry: ByExamplePreviewRow = {
      id: sample.id,
      rowNumber: sample.rowNumber,
      inputs,
      output,
      isExample: exampleKeys.has(inputsKey(inputs))
    };
    if (entry.isExample) seen.push(entry);
    else unseen.push(entry);
    if (unseen.length >= MAX_PREVIEW_ROWS) break;
  }

  return [...unseen, ...seen].slice(0, MAX_PREVIEW_ROWS);
}

function findDistinguishingSample(
  tiedPrograms: readonly ByExampleProgram[],
  columns: readonly ColumnSchema[],
  examples: readonly ByExampleParsedExample[],
  sampleRows: readonly ByExampleSampleRow[]
): ByExampleSampleRow | undefined {
  if (tiedPrograms.length < 2) return undefined;
  const [first, second] = tiedPrograms;
  if (!first || !second) return undefined;
  const exampleKeys = new Set(examples.map((example) => inputsKey(example.inputs)));
  for (const sample of sampleRows) {
    if (!columns.every((column) => sample.values.has(column.id))) continue;
    const inputs = columns.map((column) => sample.values.get(column.id) ?? null);
    if (exampleKeys.has(inputsKey(inputs))) continue;
    const map = exampleInputMap(columns, inputs);
    const left = evaluateByExampleProgram(first, map);
    const right = evaluateByExampleProgram(second, map);
    if (left !== undefined && right !== undefined && !valuesEqual(left, right)) {
      return sample;
    }
  }
  return undefined;
}

export function computeByExampleLivePreview({
  rows,
  columns,
  outputType,
  newColumn,
  sampleRows,
  backend,
  rLibrary
}: {
  rows: readonly ByExampleRowState[];
  columns: readonly ColumnSchema[];
  outputType: ByExampleOutputType;
  newColumn: string;
  sampleRows: readonly ByExampleSampleRow[];
  backend?: DataBackend;
  rLibrary?: RLibrary;
}): ByExampleLivePreview {
  const engineLabel = formatByExampleEngineLabel(backend, rLibrary);
  const filled = extractFilledExamples(rows, columns, outputType);

  if (columns.length === 0 || filled.length === 0) {
    return {
      status: "empty",
      filledCount: 0,
      headline: "Enter 2 examples to infer a rule",
      detail: "Usually 2 different rows are enough. We check live as you type and tell you if a 3rd would help.",
      candidateCount: 0,
      equallySimpleCount: 0,
      previewRows: [],
      engineLabel
    };
  }

  const stringColumnIds = new Set(columns.filter((col) => col.type === "string").map((col) => col.id));
  if (filled.length === 1) {
    const candidates = synthesizeCandidates(columns, filled, false);
    const best = candidates[0]?.program;
    return {
      status: "needs-more",
      filledCount: 1,
      headline: "1 of 2 examples filled",
      detail: best
        ? "Fill example 2 to confirm which rule matches."
        : "Fill example 2 so Open Wrangler can infer a rule.",
      program: best,
      ruleTokens: best ? byExampleProgramSummaryTokens(best) : undefined,
      candidateCount: candidates.length,
      equallySimpleCount: best ? candidates.filter((item) => item.cost === candidates[0]!.cost).length : 0,
      previewRows: best ? buildPreviewRows(best, columns, filled, sampleRows) : [],
      generatedCode: best ? emitByExampleCodeSnippet(best, newColumn, backend, rLibrary, stringColumnIds) : undefined,
      engineLabel
    };
  }

  const candidates = synthesizeCandidates(columns, filled, true);
  if (candidates.length === 0) {
    return {
      status: "no-match",
      filledCount: filled.length,
      headline: `No rule matches all ${filled.length} examples yet`,
      detail: "Check for typos in the outputs, or add another example.",
      candidateCount: 0,
      equallySimpleCount: 0,
      previewRows: [],
      engineLabel
    };
  }

  const bestCost = candidates[0]!.cost;
  const tied = candidates.filter((item) => item.cost === bestCost);
  const best = candidates[0]!.program;
  const previewRows = buildPreviewRows(best, columns, filled, sampleRows);
  const generatedCode = emitByExampleCodeSnippet(best, newColumn, backend, rLibrary, stringColumnIds);
  const ruleTokens = byExampleProgramSummaryTokens(best);

  if (tied.length > 1) {
    const distinguishingSample = findDistinguishingSample(
      tied.map((item) => item.program),
      columns,
      filled,
      sampleRows
    );
    return {
      status: "ambiguous",
      filledCount: filled.length,
      headline: `${tied.length} rules still match`,
      detail: distinguishingSample
        ? `Add 1 more example (such as row ${distinguishingSample.rowNumber + 1}) to narrow it down, or preview the top match.`
        : "Add 1 more example with a different input pattern to narrow it down, or preview the top match.",
      program: best,
      ruleTokens,
      candidateCount: candidates.length,
      equallySimpleCount: tied.length,
      distinguishingSample,
      previewRows,
      generatedCode,
      engineLabel
    };
  }

  return {
    status: "ready",
    filledCount: filled.length,
    headline: `Rule matched from ${filled.length} examples`,
    detail: "Enough examples to preview. Check the sample rows and generated code below.",
    program: best,
    ruleTokens,
    candidateCount: candidates.length,
    equallySimpleCount: 1,
    previewRows,
    generatedCode,
    engineLabel
  };
}
