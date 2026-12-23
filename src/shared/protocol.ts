export * from "./protocol.generated";

import type {
  ColumnVisualization,
  DataBackend,
  GridPage,
  LiveGridPage,
  OpenWranglerRequest,
  RLibrary,
  SessionSource,
  SourceCapabilities
} from "./protocol.generated";
import { rLibraries } from "./protocol.generated";

export const PROTOCOL_VERSION = 5 as const;
export const PROTOCOL_RECORD_SEPARATOR = "\x1e" as const;

export type NumericVisualization = Extract<ColumnVisualization, { kind: "numeric" }>;
export type SessionBoundRequest = Extract<OpenWranglerRequest, { sessionId: string }>;
export type OptionalViewingCapability = "filter" | "sort" | "profile" | "columnValues" | "find";
export type AnalyticsCapability = "pairAnalysis" | "dataHealth";

/** Analytics surfaces require explicit support; omitted flags stay hidden, including native R sessions. */
export function supportsAnalyticsCapability(
  capabilities: SourceCapabilities | undefined,
  capability: AnalyticsCapability
): boolean {
  return capabilities?.[capability] === true;
}

export function isDuckDBTableSource(source: SessionSource): boolean {
  return (
    source.kind === "file" &&
    source.importOptions?.duckdbSchema !== undefined &&
    source.importOptions.duckdbTable !== undefined
  );
}

export function isFileDatasetSource(source: SessionSource): boolean {
  return source.kind === "file" && source.importOptions?.glob !== undefined;
}

export function isRemoteSource(source: SessionSource): boolean {
  if (source.kind !== "file") return false;
  const options = source.importOptions;
  return options !== undefined && (options.remoteFormat !== undefined || options.remoteTimeoutMs !== undefined);
}

export function isSQLiteTableSource(source: SessionSource): boolean {
  return source.kind === "file" && source.importOptions?.sqliteTable !== undefined;
}

export function isLakehouseSource(source: SessionSource): boolean {
  return source.kind === "file" && source.importOptions?.lakehouse !== undefined;
}

/** Sources whose runtime sessions are permanently read-only, including viewing-mode clones. */
export function isReadOnlySource(source: SessionSource): boolean {
  return isDuckDBTableSource(source) || isRemoteSource(source) || isSQLiteTableSource(source);
}

export function sourceDisplayLabel(source: SessionSource): string {
  if (isRemoteSource(source)) {
    const format = source.importOptions?.remoteFormat;
    return format === "parquet"
      ? "Remote Parquet source"
      : format === "tsv"
        ? "Remote TSV source"
        : "Remote CSV source";
  }
  if (isSQLiteTableSource(source)) {
    return `${JSON.stringify(source.importOptions?.sqliteTable)} (${source.label})`;
  }
  if (!isDuckDBTableSource(source)) return source.label;
  const table = `${JSON.stringify(source.importOptions?.duckdbSchema)}.${JSON.stringify(source.importOptions?.duckdbTable)}`;
  const joinTable = source.importOptions?.duckdbJoinTable;
  return joinTable === undefined
    ? `${table} (${source.label})`
    : `${table} NATURAL JOIN ${JSON.stringify(source.importOptions?.duckdbJoinSchema)}.${JSON.stringify(joinTable)} (${source.label})`;
}

/** A safe diagnostic label for remote sources that never includes the URL or its host and path. */
export function sourceDiagnosticLabel(source: SessionSource): string {
  return isRemoteSource(source) ? sourceDisplayLabel(source) : source.label;
}

/** Omitted viewing capabilities retain the original supported default. */
export function supportsViewingCapability(
  capabilities: SourceCapabilities | undefined,
  capability: OptionalViewingCapability
): boolean {
  return capabilities?.[capability] !== false;
}

export function dataBackendLabel(backend: DataBackend): string {
  switch (backend) {
    case "polars":
      return "Polars";
    case "duckdb":
      return "DuckDB";
    case "pandas":
      return "Pandas";
    case "r":
      return "R";
  }
}

export function isRLibrary(value: unknown): value is RLibrary {
  return rLibraries.some((library) => library === value);
}

export function rLibraryLabel(library: RLibrary): string {
  switch (library) {
    case "base":
      return "base";
    case "dplyr":
      return "dplyr";
    case "data.table":
      return "data.table";
    case "collapse":
      return "collapse";
  }
}

/** The engine label shared by the badge, engine picker, panel title and messages, such as "Python · Polars" or "R · base". */
export function engineLabel(backend: DataBackend, rLibrary?: RLibrary): string {
  return backend === "r" ? `R · ${rLibraryLabel(rLibrary ?? "base")}` : `Python · ${dataBackendLabel(backend)}`;
}

export function isSessionBoundRequest(request: OpenWranglerRequest): request is SessionBoundRequest {
  return "sessionId" in request;
}

export function liveGridPageHasMore(page: LiveGridPage): boolean {
  return page.totalRows === null ? page.hasMore : page.offset + page.rows.length < page.totalRows;
}

export function isExactGridPage(page: LiveGridPage): page is GridPage {
  return page.totalRows !== null;
}

/**
 * Return the finite virtual-scroll runway for a live page without presenting it
 * as an exact dataset count. Pages without a total expose only one additional
 * block, so the user can move forward progressively without an unbounded fake
 * scrollbar.
 */
export function liveGridLogicalRowExtent(page: LiveGridPage): number {
  if (page.totalRows !== null) return page.totalRows;
  return Math.min(Number.MAX_SAFE_INTEGER, page.offset + page.rows.length + page.limit);
}

export function formatSessionRowCount(rows: number | null): string {
  return rows === null ? "Not counted" : rows.toLocaleString();
}
