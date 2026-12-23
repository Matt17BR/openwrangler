import type { ColumnSchema, DataBackend, RLibrary, SessionMetadata, TransformStep } from "./protocol";
import { operationByKind } from "./operations";
import { hasUnpairedSurrogate, isRecord } from "./runtimeGuards";
import { parseStrictJson } from "./strictJson.cjs";

export type PipelineReportLanguage = "python" | "r";
export type PipelineReportFormat = "ipynb" | "qmd";

export interface PipelineReportParameter {
  readonly name: string;
  readonly type: "string" | "integer" | "number" | "boolean" | "date" | "datetime";
  readonly value: string | number | boolean;
}

export interface PipelineReportInput {
  readonly sourceLabel: string;
  readonly backend: Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
  readonly rLibrary?: RLibrary;
  readonly language: PipelineReportLanguage;
  readonly shape: { readonly rows: number | null; readonly columns: number };
  readonly schema: readonly ColumnSchema[];
  readonly stats?: SessionMetadata["stats"];
  readonly steps: readonly TransformStep[];
  readonly code: string;
  readonly parameters?: readonly PipelineReportParameter[];
  readonly title?: string;
}

const REPORT_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const NOTEBOOK_CELL_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const REPORT_BASE_PARAMETER_NAMES = new Set(["report_source", "report_backend", "report_r_library"]);

/** Builds a clean nbformat 4 notebook report containing plan, quality summary, parameters, and code. */
export function buildIpynbReport(input: PipelineReportInput): string {
  if (!input.code.trim()) throw new TypeError("A report requires generated cleaning code.");
  const title = reportTitle(input);
  const parameters = reportParameters(input);
  const report = {
    cells: [
      markdownCell("report-title", `# ${title}`),
      markdownCell("report-quality-summary", reportQualitySummary(input)),
      {
        cell_type: "code",
        id: "report-parameters",
        execution_count: null,
        metadata: {
          tags: ["parameters"],
          openWrangler: { kind: "reportParameters", version: 1 }
        },
        outputs: [],
        source: sourceLines(parameterCellCode(input.language, parameters))
      },
      {
        cell_type: "code",
        id: "report-clean-data",
        execution_count: null,
        metadata: {
          openWrangler: { kind: "cleanData", version: 1 }
        },
        outputs: [],
        source: sourceLines(input.code)
      }
    ],
    metadata: {
      kernelspec:
        input.language === "r"
          ? { display_name: "R", language: "R", name: "ir" }
          : { display_name: "Python 3", language: "python", name: "python3" },
      language_info: input.language === "r" ? { name: "R" } : { name: "python" },
      openWrangler: { version: 1 }
    },
    nbformat: 4,
    nbformat_minor: 5
  };
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Builds a Quarto report with YAML parameters, markdown summaries, and one executable chunk. */
export function buildQmdReport(input: PipelineReportInput): string {
  if (!input.code.trim()) throw new TypeError("A report requires generated cleaning code.");
  const title = reportTitle(input);
  const parameters = reportParameters(input);
  const language = input.language === "r" ? "r" : "python";
  const fence = codeFence(input.code);
  const frontMatter = [
    "---",
    `title: ${JSON.stringify(title)}`,
    "format: html",
    "params:",
    ...parameters.map((parameter) => `  ${parameter.name}: ${yamlScalar(parameter.type, parameter.value)}`),
    "---"
  ].join("\n");
  return [
    frontMatter,
    "",
    `# ${title}`,
    "",
    reportQualitySummary(input),
    "",
    "## Generated cleaning code",
    "",
    `${fence}{${language}}`,
    input.code.trimEnd(),
    fence,
    ""
  ].join("\n");
}

export function buildPipelineReport(input: PipelineReportInput, format: PipelineReportFormat): string {
  return format === "ipynb" ? buildIpynbReport(input) : buildQmdReport(input);
}

/** Returns a concise validation error for a generated `.ipynb` report, or undefined when valid. */
export function validateIpynbReport(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch (error) {
    return error instanceof Error ? error.message : "The notebook report is not valid JSON.";
  }
  if (!isRecord(parsed) || parsed.nbformat !== 4 || !Array.isArray(parsed.cells)) {
    return "The notebook report is missing nbformat 4 cells.";
  }
  if (typeof parsed.nbformat_minor !== "number" || !isRecord(parsed.metadata)) {
    return "The notebook report metadata is malformed.";
  }
  const kernelspec = parsed.metadata.kernelspec;
  const languageInfo = parsed.metadata.language_info;
  if (!isRecord(kernelspec) || !isRecord(languageInfo) || typeof languageInfo.name !== "string") {
    return "The notebook report is missing kernel metadata.";
  }
  let parameterCell = false;
  let codeCell = false;
  const cellIds = new Set<string>();
  for (const cell of parsed.cells) {
    if (
      !isRecord(cell) ||
      typeof cell.id !== "string" ||
      !NOTEBOOK_CELL_ID.test(cell.id) ||
      cellIds.has(cell.id) ||
      !Array.isArray(cell.source) ||
      !cell.source.every((line) => typeof line === "string")
    ) {
      return "A notebook report cell has an invalid id or source.";
    }
    cellIds.add(cell.id);
    if (!isRecord(cell.metadata)) return "A notebook report cell has invalid metadata.";
    if (cell.cell_type === "markdown") continue;
    if (cell.cell_type !== "code" || !Array.isArray(cell.outputs) || cell.execution_count !== null) {
      return "A notebook report code cell is malformed.";
    }
    const tags = cell.metadata.tags;
    if (Array.isArray(tags) && tags.includes("parameters")) parameterCell = true;
    if (isRecord(cell.metadata.openWrangler) && cell.metadata.openWrangler.kind === "cleanData") codeCell = true;
  }
  if (!parameterCell) return "The notebook report is missing its parameters cell.";
  if (!codeCell) return "The notebook report is missing its generated code cell.";
  return undefined;
}

/** Returns a concise validation error for a generated `.qmd` report, or undefined when valid. */
export function validateQmdReport(text: string): string | undefined {
  const lines = text.split(/\r\n|\r|\n/u);
  if (lines[0] !== "---") return "The Quarto report is missing its YAML front matter.";
  const end = lines.indexOf("---", 1);
  if (end < 0) return "The Quarto report front matter is not closed.";
  const frontMatter = lines.slice(1, end);
  if (!frontMatter.some((line) => /^title: /u.test(line))) return "The Quarto report front matter is missing a title.";
  if (!frontMatter.some((line) => /^format: /u.test(line)))
    return "The Quarto report front matter is missing a format.";
  if (!frontMatter.some((line) => line === "params:")) return "The Quarto report front matter is missing params.";
  let fence: { readonly character: "`"; readonly length: number } | undefined;
  let executableChunks = 0;
  for (const line of lines.slice(end + 1)) {
    const opening = /^(`{3,})\{([A-Za-z0-9_]+)[^}]*\}\s*$/u.exec(line);
    if (!fence) {
      if (!opening) continue;
      fence = { character: "`", length: opening[1]!.length };
      executableChunks += 1;
      continue;
    }
    if (new RegExp("^`{" + fence.length + ",}\\s*$", "u").test(line)) fence = undefined;
  }
  if (fence) return "The Quarto report contains an unclosed code chunk.";
  if (executableChunks === 0) return "The Quarto report is missing an executable code chunk.";
  return undefined;
}

function reportTitle(input: PipelineReportInput): string {
  const title = input.title ?? `Cleaning report for ${input.sourceLabel}`;
  return (
    title
      .replace(/[\r\n]+/gu, " ")
      .trim()
      .slice(0, 240) || "Cleaning report"
  );
}

function reportParameters(input: PipelineReportInput): readonly PipelineReportParameter[] {
  const parameters: PipelineReportParameter[] = [];
  const names = new Set<string>();
  for (const parameter of input.parameters ?? []) {
    if (
      !REPORT_IDENTIFIER.test(parameter.name) ||
      hasUnpairedSurrogate(parameter.name) ||
      REPORT_BASE_PARAMETER_NAMES.has(parameter.name) ||
      names.has(parameter.name) ||
      !isSupportedReportValue(parameter.type, parameter.value)
    ) {
      throw new TypeError(`Report parameter “${parameter.name}” is invalid or repeated.`);
    }
    names.add(parameter.name);
    parameters.push(parameter);
  }
  const base: PipelineReportParameter[] = [
    { name: "report_source", type: "string", value: input.sourceLabel },
    { name: "report_backend", type: "string", value: input.backend }
  ];
  if (input.backend === "r") {
    base.push({ name: "report_r_library", type: "string", value: input.rLibrary ?? "base" });
  }
  for (const parameter of base) {
    if (!names.has(parameter.name)) {
      names.add(parameter.name);
      parameters.push(parameter);
    }
  }
  return parameters;
}

function isSupportedReportValue(
  type: PipelineReportParameter["type"],
  value: unknown
): value is PipelineReportParameter["value"] {
  if (type === "string" || type === "date" || type === "datetime") {
    return typeof value === "string" && !hasUnpairedSurrogate(value) && !value.includes("\0");
  }
  if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "boolean";
}

function markdownCell(id: string, markdown: string): unknown {
  return { cell_type: "markdown", id, metadata: {}, source: sourceLines(`${markdown.trimEnd()}\n`) };
}

function sourceLines(text: string): string[] {
  const lines = text.replace(/\r\n|\r/gu, "\n").split("\n");
  const result: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const last = index === lines.length - 1;
    if (last && lines[index] === "") continue;
    result.push(last ? lines[index]! : `${lines[index]}\n`);
  }
  return result.length > 0 ? result : [""];
}

function parameterCellCode(language: PipelineReportLanguage, parameters: readonly PipelineReportParameter[]): string {
  return `${parameters
    .map((parameter) =>
      language === "r"
        ? `${parameter.name} <- ${rLiteral(parameter.type, parameter.value)}`
        : `${parameter.name} = ${pythonLiteral(parameter.type, parameter.value)}`
    )
    .join("\n")}\n`;
}

function pythonLiteral(type: PipelineReportParameter["type"], value: string | number | boolean): string {
  if (type === "boolean") return value === true ? "True" : "False";
  if (type === "integer" || type === "number") return String(value);
  return JSON.stringify(value);
}

function rLiteral(type: PipelineReportParameter["type"], value: string | number | boolean): string {
  if (type === "boolean") return value === true ? "TRUE" : "FALSE";
  if (type === "integer" || type === "number") return String(value);
  return JSON.stringify(value);
}

function yamlScalar(type: PipelineReportParameter["type"], value: string | number | boolean): string {
  if (type === "boolean") return value === true ? "true" : "false";
  if (type === "integer" || type === "number") return String(value);
  return JSON.stringify(value);
}

function reportQualitySummary(input: PipelineReportInput): string {
  const rows = input.shape.rows === null ? "Not counted" : input.shape.rows.toLocaleString("en-US");
  const missingCells = input.stats ? input.stats.missingCells.toLocaleString("en-US") : "Not available";
  const missingRows = input.stats ? input.stats.missingRows.toLocaleString("en-US") : "Not available";
  const duplicateRows =
    input.stats && input.stats.duplicateRows !== null
      ? input.stats.duplicateRows.toLocaleString("en-US")
      : "Not available";
  const engine = input.backend === "r" ? `R (${input.rLibrary ?? "base"})` : input.backend;
  const missingByColumn = new Map(
    (input.stats?.missingValuesByColumn ?? []).map((entry) => [entry.column, entry.count])
  );
  const lines = [
    "## Data quality summary",
    "",
    `- Source: ${markdownInlineCode(input.sourceLabel)}`,
    `- Engine: ${engine}`,
    `- Rows: ${rows}`,
    `- Columns: ${input.shape.columns.toLocaleString("en-US")}`,
    `- Missing cells: ${missingCells}`,
    `- Rows with missing values: ${missingRows}`,
    `- Duplicate rows: ${duplicateRows}`,
    "",
    "| Column | Type | Raw type | Nullable | Missing values |",
    "| --- | --- | --- | --- | --- |",
    ...input.schema.map((column) => {
      const missing = missingByColumn.get(column.name);
      return `| ${escapeTableCell(column.name)} | ${escapeTableCell(column.type)} | ${escapeTableCell(column.rawType)} | ${column.nullable ? "yes" : "no"} | ${missing === undefined ? "not available" : missing.toLocaleString("en-US")} |`;
    }),
    "",
    "## Cleaning plan",
    "",
    ...input.steps.map((step, index) => `${index + 1}. **${operationByKind(step.kind).title}** (\`${step.kind}\`)`),
    ""
  ];
  return lines.join("\n").trimEnd();
}

function markdownInlineCode(value: string): string {
  const normalized = value.replace(/[\r\n]+/gu, " ");
  let ticks = 1;
  while (normalized.includes("`".repeat(ticks))) ticks += 1;
  const fence = "`".repeat(ticks);
  const pad = normalized.startsWith("`") || normalized.endsWith("`") ? " " : "";
  return `${fence}${pad}${normalized}${pad}${fence}`;
}

function escapeTableCell(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\|/gu, "\\|")
    .replace(/[\r\n]+/gu, " ")
    .trim();
}

function codeFence(code: string): string {
  let longest = 0;
  for (const match of code.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}
