import { hasControlCharacter } from "./runtimeGuards";

export type RemoteSourceFormat = "parquet" | "csv" | "tsv";

export const REMOTE_SOURCE_EXTENSIONS: Readonly<Record<RemoteSourceFormat, string>> = Object.freeze({
  parquet: ".parquet",
  csv: ".csv",
  tsv: ".tsv"
});

export const MAX_REMOTE_URL_CHARACTERS = 2_048;
export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;
export const MIN_REMOTE_TIMEOUT_MS = 1_000;
export const MAX_REMOTE_TIMEOUT_MS = 300_000;

export function remoteSourceLabel(format: RemoteSourceFormat): string {
  return format === "parquet" ? "Remote Parquet source" : format === "tsv" ? "Remote TSV source" : "Remote CSV source";
}

export function inferRemoteSourceFormat(value: string): RemoteSourceFormat | undefined {
  const path = value.split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (path.endsWith(".parquet")) return "parquet";
  if (path.endsWith(".csv")) return "csv";
  if (path.endsWith(".tsv")) return "tsv";
  return undefined;
}

export type RemoteSourceInput =
  | { readonly ok: true; readonly url: string; readonly format: RemoteSourceFormat }
  | { readonly ok: false; readonly reason: string };

export function validateRemoteSourceInput(value: string): RemoteSourceInput {
  if (value.length === 0 || value.length > MAX_REMOTE_URL_CHARACTERS) {
    return { ok: false, reason: "Enter a remote URL up to 2,048 characters long." };
  }
  const hasUnsupportedCharacter = [...value].some((character) => {
    const point = character.codePointAt(0)!;
    return point <= 0x20 || (point >= 0x7f && point <= 0x9f);
  });
  if (value.includes("\\") || hasControlCharacter(value) || hasUnsupportedCharacter) {
    return { ok: false, reason: "Remote URLs must not contain spaces, backslashes, or control characters." };
  }
  if (/[\uD800-\uDFFF]/u.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, ""))) {
    return { ok: false, reason: "Remote URLs must contain valid Unicode text." };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: "Enter a valid https://, s3://, or gs:// URL." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "s3:" && parsed.protocol !== "gs:") {
    return { ok: false, reason: "Remote sources support only https://, s3://, and gs:// URLs." };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Remote URLs must not embed user names or credentials." };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, reason: "Remote URLs require a host or bucket name." };
  }
  if (parsed.hash.length > 0) {
    return { ok: false, reason: "Remote URLs must not include a fragment." };
  }
  if (parsed.protocol === "https:" && parsed.pathname.length === 0) {
    return { ok: false, reason: "HTTPS remote sources require a file path." };
  }
  const format = inferRemoteSourceFormat(parsed.pathname);
  if (!format) {
    return { ok: false, reason: "Remote sources must end in .parquet, .csv, or .tsv." };
  }
  return { ok: true, url: value, format };
}

export function isAllowedRemoteUrlForFormat(value: unknown, formatName: string): boolean {
  if (typeof value !== "string") return false;
  const validated = validateRemoteSourceInput(value);
  return validated.ok && validated.format === formatName;
}
