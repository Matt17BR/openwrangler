import * as path from "node:path";

const COMPRESSED_SUFFIXES = new Set([".gz", ".zst"]);
const COMPRESSIBLE_TEXT_EXTENSIONS = new Set([".csv", ".tsv", ".jsonl", ".ndjson"]);

export type FileCompressionSuffix = ".gz" | ".zst";

/** Return the compression suffix for supported compressed tabular files (e.g. `.csv.gz` -> `.gz`). */
export function fileCompressionSuffix(filePath: string): FileCompressionSuffix | undefined {
  const outer = path.extname(filePath).toLowerCase();
  if (!COMPRESSED_SUFFIXES.has(outer)) return undefined;
  const inner = path.extname(filePath.slice(0, -outer.length)).toLowerCase();
  return COMPRESSIBLE_TEXT_EXTENSIONS.has(inner) ? (outer as FileCompressionSuffix) : undefined;
}

/** Return the logical lowercase extension (e.g. `data.csv.gz` -> `.csv`, `rows.json` -> `.json`). */
export function normalizedFileExtension(filePath: string): string {
  const compression = fileCompressionSuffix(filePath);
  if (compression) {
    return path.extname(filePath.slice(0, -compression.length)).toLowerCase();
  }
  return path.extname(filePath).toLowerCase();
}
