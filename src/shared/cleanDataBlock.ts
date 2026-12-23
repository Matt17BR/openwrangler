import { hasUnpairedSurrogate } from "./runtimeGuards";

export type CleanDataBlockLanguage = "python" | "r";

export interface CleanDataRecipeReference {
  readonly relativePath: string;
  readonly line: number;
}

export interface ScannedCleanDataBlock {
  readonly language: CleanDataBlockLanguage;
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly indentation: string;
  readonly canonicalText: string;
  readonly recipeReference?: CleanDataRecipeReference;
}

export type ReplaceCleanDataBlockResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly replacementBlockText: string;
      readonly startOffset: number;
      readonly endOffset: number;
    }
  | { readonly ok: false; readonly reason: "missing" | "ambiguous" | "invalid-replacement" };

interface SourceLine {
  readonly content: string;
  readonly start: number;
  readonly end: number;
  readonly contentEnd: number;
  readonly lineBreak: string;
}

const MAX_BLOCK_SCAN_CHARACTERS = 4 * 1024 * 1024;
const MAX_RECIPE_REFERENCE_LENGTH = 512;
const RECIPE_COMMENT = /^[\t ]*#[\t ]*openwrangler:recipe=([^\s]+)[\t ]*$/u;
const PYTHON_FUNCTION = /^([ \t]*)def[ \t]+clean_data[ \t]*\(/u;
const R_FUNCTION = /^([ \t]*)clean_data[ \t]*<-[ \t]*function[ \t]*\([^)]*\)[ \t]*\{/u;

/** Finds every top-level generated clean_data function block in a source document. */
export function scanCleanDataBlocks(text: string, language: CleanDataBlockLanguage): readonly ScannedCleanDataBlock[] {
  if (typeof text !== "string" || text.length > MAX_BLOCK_SCAN_CHARACTERS) return [];
  const lines = splitLines(text);
  const blocks: ScannedCleanDataBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const python = language === "python" ? PYTHON_FUNCTION.exec(line.content) : null;
    const r = language === "r" ? R_FUNCTION.exec(line.content) : null;
    if (!python && !r) {
      index += 1;
      continue;
    }
    const endLine = language === "python" ? pythonBlockEnd(lines, index, python![1]!) : rBlockEnd(lines, index);
    if (endLine === undefined) {
      index += 1;
      continue;
    }
    blocks.push(createBlock(text, lines, language, index, endLine, (python ?? r)![1] ?? ""));
    index = endLine;
  }
  return blocks;
}

/** Extracts the single clean_data function block from generated code. */
export function extractCleanDataBlock(
  code: string,
  language?: CleanDataBlockLanguage
): ScannedCleanDataBlock | undefined {
  const languages: readonly CleanDataBlockLanguage[] = language ? [language] : ["python", "r"];
  for (const candidate of languages) {
    const blocks = scanCleanDataBlocks(code, candidate);
    if (blocks.length === 1) return blocks[0];
    if (blocks.length > 1) return undefined;
  }
  return undefined;
}

/**
 * Replaces the exact recognized clean_data block. A changed, missing, duplicated,
 * or malformed target block fails closed instead of rewriting unrelated code.
 */
export function replaceCleanDataBlock(
  text: string,
  expected: Pick<ScannedCleanDataBlock, "text" | "canonicalText">,
  replacementCanonicalText: string,
  language: CleanDataBlockLanguage
): ReplaceCleanDataBlockResult {
  const replacementLines = canonicalLines(replacementCanonicalText);
  if (replacementLines.length === 0) return { ok: false, reason: "invalid-replacement" };
  const matches = scanCleanDataBlocks(text, language).filter(
    (block) => block.text === expected.text && block.canonicalText === expected.canonicalText
  );
  if (matches.length === 0) return { ok: false, reason: "missing" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  const target = matches[0]!;
  const eol = target.text.includes("\r\n") ? "\r\n" : "\n";
  const endsWithLineBreak = target.text.endsWith("\n") || target.text.endsWith("\r");
  const replacementBlockText =
    replacementLines.map((line) => (line.length === 0 ? "" : `${target.indentation}${line}`)).join(eol) +
    (endsWithLineBreak ? eol : "");
  return {
    ok: true,
    text: text.slice(0, target.startOffset) + replacementBlockText + text.slice(target.endOffset),
    replacementBlockText,
    startOffset: target.startOffset,
    endOffset: target.endOffset
  };
}

/** Returns canonical dedented lines for hashing and replacement. */
export function canonicalCleanDataLines(text: string): readonly string[] {
  return canonicalLines(text);
}

function createBlock(
  source: string,
  lines: readonly SourceLine[],
  language: CleanDataBlockLanguage,
  startLine: number,
  endLine: number,
  indentation: string
): ScannedCleanDataBlock {
  const startOffset = lines[startLine]!.start;
  const endOffset = lines[endLine - 1]!.end;
  const blockText = source.slice(startOffset, endOffset);
  const recipeReference = parseRecipeReference(lines, startLine);
  return Object.freeze({
    language,
    startLine,
    endLine,
    startOffset,
    endOffset,
    text: blockText,
    indentation,
    canonicalText: `${canonicalLines(blockText).join("\n")}\n`,
    ...(recipeReference ? { recipeReference } : {})
  });
}

function canonicalLines(text: string): readonly string[] {
  const normalized = text.replace(/\r\n|\r/gu, "\n");
  const rawLines = normalized.split("\n");
  while (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();
  if (rawLines.length === 0) return [];
  let common = "";
  const firstNonEmpty = rawLines.find((line) => line.trim().length > 0);
  if (!firstNonEmpty) return rawLines.map(() => "");
  const leading = /^[ \t]*/u.exec(firstNonEmpty)?.[0] ?? "";
  common = leading;
  for (const line of rawLines) {
    if (line.trim().length === 0) continue;
    const candidate = /^[ \t]*/u.exec(line)?.[0] ?? "";
    common = commonPrefix(common, candidate);
    if (common.length === 0) break;
  }
  return rawLines.map((line) => (line.length === 0 ? "" : line.slice(common.length)));
}

function commonPrefix(left: string, right: string): string {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return left.slice(0, index);
}

function parseRecipeReference(lines: readonly SourceLine[], startLine: number): CleanDataRecipeReference | undefined {
  if (startLine === 0) return undefined;
  const comment = RECIPE_COMMENT.exec(lines[startLine - 1]!.content);
  if (!comment) return undefined;
  const relativePath = comment[1]!;
  if (!isSafeRelativeRecipePath(relativePath)) return undefined;
  return Object.freeze({ relativePath, line: startLine - 1 });
}

function isSafeRelativeRecipePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_RECIPE_REFERENCE_LENGTH ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value) ||
    hasUnpairedSurrogate(value) ||
    hasControlCharacter(value) ||
    !value.toLowerCase().endsWith(".owplan.json")
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 && segment !== "." && segment !== ".." && segment.trim().length > 0 && !segment.endsWith(".")
  );
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function pythonBlockEnd(lines: readonly SourceLine[], startLine: number, baseIndent: string): number | undefined {
  let lastBodyLine = startLine;
  for (let index = startLine + 1; index < lines.length; index += 1) {
    const content = lines[index]!.content;
    if (content.trim().length === 0) continue;
    const indent = /^[ \t]*/u.exec(content)?.[0] ?? "";
    if (indent.length <= baseIndent.length || !indent.startsWith(baseIndent)) break;
    lastBodyLine = index;
  }
  return lastBodyLine + 1;
}

function rBlockEnd(lines: readonly SourceLine[], startLine: number): number | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
    const content = lines[lineIndex]!.content;
    const from = lineIndex === startLine ? content.indexOf("{") : 0;
    if (lineIndex === startLine && from < 0) return undefined;
    for (let index = lineIndex === startLine ? from : 0; index < content.length; index += 1) {
      const character = content[index]!;
      if (quote !== undefined) {
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === quote) {
          quote = undefined;
        }
        continue;
      }
      if (character === "#") break;
      if (character === '"' || character === "'" || character === "`") {
        quote = character;
        continue;
      }
      if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) return lineIndex + 1;
        if (depth < 0) return undefined;
      }
    }
    escaped = false;
  }
  return undefined;
}

function splitLines(text: string): readonly SourceLine[] {
  const lines: SourceLine[] = [];
  let position = 0;
  while (position < text.length) {
    let contentEnd = position;
    while (contentEnd < text.length) {
      const character = text[contentEnd];
      if (character === "\n" || character === "\r") break;
      contentEnd += 1;
    }
    let breakEnd = contentEnd;
    if (text[breakEnd] === "\r" && text[breakEnd + 1] === "\n") breakEnd += 2;
    else if (text[breakEnd] === "\n" || text[breakEnd] === "\r") breakEnd += 1;
    lines.push({
      content: text.slice(position, contentEnd),
      start: position,
      end: breakEnd,
      contentEnd,
      lineBreak: text.slice(contentEnd, breakEnd)
    });
    position = breakEnd;
  }
  return lines;
}
