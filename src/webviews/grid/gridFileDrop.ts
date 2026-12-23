import { lookupFileFormat } from "../../shared/lookupColumns";
import type { LookupFile } from "../../shared/protocol";

function fileUriToPath(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return undefined;
    let path = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:[\\/]/u.test(path)) path = path.slice(1);
    if (url.hostname && url.hostname !== "localhost") path = `//${url.hostname}${path}`;
    return path || undefined;
  } catch {
    return undefined;
  }
}

function droppedEntries(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => {
          if (typeof item === "string") return [item];
          if (item !== null && typeof item === "object" && typeof (item as { uri?: unknown }).uri === "string") {
            return [(item as { uri: string }).uri];
          }
          return [];
        });
      }
    } catch {
      return [];
    }
  }
  return trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function entryToPath(entry: string): string | undefined {
  if (/^file:/iu.test(entry)) return fileUriToPath(entry);
  if (entry.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(entry) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(entry)) {
    return entry;
  }
  return undefined;
}

/** Reads absolute local file paths from a webview drop, supporting VS Code URI lists and Electron File paths. */
export function droppedLookupFiles(
  dataTransfer: { readonly files?: ArrayLike<unknown>; getData(type: string): string } | null
): LookupFile[] {
  if (!dataTransfer) return [];
  const rawEntries: string[] = [];
  for (const type of ["text/uri-list", "application/vnd.code.uri-list", "text/plain"]) {
    try {
      rawEntries.push(...droppedEntries(dataTransfer.getData(type)));
    } catch {
      // Some synthetic DataTransfer implementations reject unknown types.
    }
  }
  const paths: string[] = [];
  for (const entry of rawEntries) {
    const path = entryToPath(entry);
    if (path) paths.push(path);
  }
  const files = Array.from(dataTransfer.files ?? []);
  for (const file of files) {
    const path = file !== null && typeof file === "object" ? (file as { path?: unknown }).path : undefined;
    if (typeof path === "string" && path) paths.push(path);
  }
  const seen = new Set<string>();
  const result: LookupFile[] = [];
  for (const path of paths) {
    const format = lookupFileFormat(path);
    if (!format || seen.has(path)) continue;
    seen.add(path);
    result.push({ path, format });
  }
  return result;
}
