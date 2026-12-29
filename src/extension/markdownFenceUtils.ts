export interface SourceLine {
  readonly text: string;
  readonly ending: string;
}

export interface FenceOpening {
  readonly character: "`" | "~";
  readonly length: number;
  readonly indent: number;
  readonly info: string;
}

export interface FrontMatterSpan {
  readonly lines: ReadonlySet<number>;
  readonly closingIndex?: number;
}

export function splitSourceLines(source: string): SourceLine[] {
  if (source.length === 0) return [];
  const lines: SourceLine[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character !== "\r" && character !== "\n") continue;
    const ending = character === "\r" && source[index + 1] === "\n" ? "\r\n" : character;
    lines.push({ text: source.slice(start, index), ending });
    if (ending === "\r\n") index += 1;
    start = index + 1;
  }
  if (start < source.length) lines.push({ text: source.slice(start), ending: "" });
  return lines;
}

export function scanYamlFrontMatter(lines: readonly SourceLine[]): FrontMatterSpan {
  const ignored = new Set<number>();
  if (lines[0]?.text.replace(/^\uFEFF/u, "").trimEnd() !== "---") {
    return Object.freeze({ lines: ignored });
  }
  ignored.add(0);
  for (let index = 1; index < lines.length; index += 1) {
    ignored.add(index);
    if (/^(?:---|\.\.\.)[\t ]*$/u.test(lines[index]!.text)) {
      return Object.freeze({ lines: ignored, closingIndex: index });
    }
  }
  throw new SyntaxError("The document YAML front matter is not closed.");
}

export function openingFence(line: string): FenceOpening | undefined {
  const match = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/u.exec(line);
  if (!match) return undefined;
  const marker = match[2]!;
  const info = match[3]!.trim();
  if (marker[0] === "`" && info.includes("`")) return undefined;
  return Object.freeze({
    character: marker[0] as "`" | "~",
    length: marker.length,
    indent: match[1]!.length,
    info
  });
}

export function isClosingFence(line: string, character: "`" | "~", minimumLength: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[\t ]*$/u.exec(line);
  return Boolean(match && match[1]![0] === character && match[1]!.length >= minimumLength);
}

export function deindent(line: string, maximum: number): string {
  let count = 0;
  while (count < maximum && line[count] === " ") count += 1;
  return line.slice(count);
}
