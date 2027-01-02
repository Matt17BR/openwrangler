import type { ColumnSchema, OperationKind } from "../../shared/protocol";
import type { OperationIntent } from "../appState";

type NestedPathSegment = string | number;

export interface NestedTreeEntry {
  id: string;
  segments: NestedPathSegment[];
  path: string;
  label: string;
  value: unknown;
  display: string;
  container: "object" | "array" | "scalar";
  hasChildren: boolean;
}

export function buildNestedTree(raw: unknown, column: Pick<ColumnSchema, "type" | "name">): NestedTreeEntry[] {
  if (column.type === "list") {
    const named = namedListEntries(raw);
    if (named !== undefined) {
      return named.value.map((entry, index) => createEntry(entry, [index], named.names[index] ?? `[${index}]`));
    }
    if (Array.isArray(raw)) {
      return raw.map((entry, index) => createEntry(entry, [index], `[${index}]`));
    }
  }
  if (column.type === "struct" && isPlainObject(raw)) {
    return Object.keys(raw)
      .filter((key) => Object.prototype.hasOwnProperty.call(raw, key))
      .map((key) => createEntry(readProperty(raw, key), [key], key));
  }
  if (raw === undefined) return [];
  return [createEntry(raw, [], column.name)];
}

export function expandNestedEntry(entry: NestedTreeEntry): NestedTreeEntry[] {
  if (entry.container === "array" && Array.isArray(entry.value)) {
    return entry.value.map((child, index) => createEntry(child, [...entry.segments, index], `[${index}]`));
  }
  if (entry.container === "object" && isPlainObject(entry.value)) {
    const objectValue = entry.value;
    return Object.keys(objectValue)
      .filter((key) => Object.prototype.hasOwnProperty.call(objectValue, key))
      .map((key) => createEntry(readProperty(objectValue, key), [...entry.segments, key], key));
  }
  return [];
}

export function nestedEntryOperationIntent(
  column: Pick<ColumnSchema, "id" | "name" | "type">,
  entry: NestedTreeEntry
): OperationIntent | undefined {
  if (column.type === "list") {
    return operationIntent("explodeList", { column: { id: column.id, name: column.name } });
  }
  if (
    column.type === "struct" &&
    entry.container === "scalar" &&
    entry.segments.length === 1 &&
    typeof entry.segments[0] === "string"
  ) {
    const field = entry.segments[0];
    return operationIntent("extractStructFields", {
      column: { id: column.id, name: column.name },
      fields: [{ field, newColumn: field }]
    });
  }
  return undefined;
}

export function nestedOperationAvailabilityLabel(
  column: Pick<ColumnSchema, "type">,
  entry: NestedTreeEntry
): string | undefined {
  if (column.type === "list") return "Expand list into rows";
  if (
    column.type === "struct" &&
    entry.container === "scalar" &&
    entry.segments.length === 1 &&
    typeof entry.segments[0] === "string"
  ) {
    return `Extract field ${entry.segments[0]}`;
  }
  return undefined;
}

function operationIntent(
  operationKind: Extract<OperationKind, "extractStructFields" | "explodeList">,
  initialParams: Record<string, unknown>
): OperationIntent {
  return { action: "open", operationKind, initialParams };
}

function createEntry(value: unknown, segments: NestedPathSegment[], label: string): NestedTreeEntry {
  if (Array.isArray(value)) {
    return {
      id: JSON.stringify(segments),
      segments,
      path: formatNestedPath(segments),
      label,
      value,
      display: `[${value.length.toLocaleString()} ${value.length === 1 ? "item" : "items"}]`,
      container: "array",
      hasChildren: value.length > 0
    };
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => Object.prototype.hasOwnProperty.call(value, key));
    return {
      id: JSON.stringify(segments),
      segments,
      path: formatNestedPath(segments),
      label,
      value,
      display: `{${keys.length.toLocaleString()} ${keys.length === 1 ? "field" : "fields"}}`,
      container: "object",
      hasChildren: keys.length > 0
    };
  }
  return {
    id: JSON.stringify(segments),
    segments,
    path: formatNestedPath(segments),
    label,
    value,
    display: formatNestedScalar(value),
    container: "scalar",
    hasChildren: false
  };
}

function formatNestedPath(segments: readonly NestedPathSegment[]): string {
  let path = "";
  for (const segment of segments) {
    if (typeof segment === "number") {
      path += `[${segment}]`;
      continue;
    }
    path += path === "" ? segment : `.${segment}`;
  }
  return path;
}

function formatNestedScalar(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return String(value);
}

function namedListEntries(raw: unknown): { names: readonly (string | null)[]; value: readonly unknown[] } | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes("names") || !keys.includes("values")) return undefined;
  const names = readProperty(raw, "names");
  const values = readProperty(raw, "values");
  if (!Array.isArray(names) || !Array.isArray(values) || names.length !== values.length) return undefined;
  if (!names.every((name) => name === null || typeof name === "string")) return undefined;
  return { names: names as readonly (string | null)[], value: values };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readProperty(value: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}
