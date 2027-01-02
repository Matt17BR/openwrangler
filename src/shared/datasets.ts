export const MAX_DATASET_GLOB_CHARACTERS = 1_024;
export const MIN_DATASET_MEMORY_LIMIT_MB = 64;
export const MAX_DATASET_MEMORY_LIMIT_MB = 65_536;

const DATASET_GLOB_EXTENSION = /\.(parquet|csv|tsv)$/iu;
const DATASET_GLOB_METACHARACTER = /[*?[{]/u;

export function datasetGlobExtension(glob: string): "parquet" | "csv" | "tsv" | undefined {
  const match = DATASET_GLOB_EXTENSION.exec(glob);
  return match ? (match[1]!.toLowerCase() as "parquet" | "csv" | "tsv") : undefined;
}

/** Validate a portable relative dataset glob anchored at its SessionSource.path directory. */
export function isValidDatasetGlob(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_DATASET_GLOB_CHARACTERS) return false;
  if (/[\0\r\n\\]/u.test(value) || /[\uD800-\uDFFF]/u.test(value)) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/u.test(value) || value.endsWith("/")) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return false;
  return datasetGlobExtension(value) !== undefined;
}

export function isValidDatasetMemoryLimitMb(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_DATASET_MEMORY_LIMIT_MB &&
    value <= MAX_DATASET_MEMORY_LIMIT_MB
  );
}

/**
 * Split an absolute or workspace-relative glob pattern into an existing-looking base directory and a
 * portable relative glob. The host resolves the base path before constructing a source.
 */
export function splitDatasetGlobPattern(
  pattern: string,
  workspaceDirectory: string | undefined
): { readonly base: string; readonly glob: string } | undefined {
  let normalized = pattern.trim().replaceAll("\\", "/");
  if (!normalized) return undefined;
  const absolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  if (!absolute) {
    if (!workspaceDirectory) return undefined;
    const workspace = workspaceDirectory.replaceAll("\\", "/").replace(/\/+$/u, "");
    normalized = `${workspace}/${normalized.replace(/^\.\//u, "")}`;
  }
  const segments = normalized.split("/");
  const wildcardIndex = segments.findIndex((segment) => DATASET_GLOB_METACHARACTER.test(segment));
  if (wildcardIndex <= 0) return undefined;
  let base = segments.slice(0, wildcardIndex).join("/");
  if (base === "" && normalized.startsWith("/")) {
    base = "/";
  } else if (/^[A-Za-z]:$/u.test(base)) {
    base = `${base}/`;
  }
  if (!base) return undefined;
  const glob = segments.slice(wildcardIndex).join("/");
  return isValidDatasetGlob(glob) ? { base, glob } : undefined;
}
