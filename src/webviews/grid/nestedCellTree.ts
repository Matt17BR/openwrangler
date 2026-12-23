import type { ColumnSchema, OperationKind } from "../../shared/protocol";
import type { OperationIntent } from "../appState";

export type NestedPathSegment = string | number;

export interface NestedTreeEntry {
  id: string;
  segments: NestedPathSegment[];
  path: string;
  label: string;
  value: unknown;
  display: string;
  container: "object" | "array" | "scalar";
  children: NestedTreeEntry[];
}

const maximumNestedDepth = 16;
const maximumNestedEntries = 512;

export function buildNestedTree(raw: unknown, column: Pick<ColumnSchema, "type" | "name">): NestedTreeEntry[] {
  const budget = { remaining: maximumNestedEntries };
  if (column.type === "list") {
    const named = namedListEntries(raw);
    if (named !== undefined) {
      return buildSiblings(
        named.value.map((entry, index) => ({
          value: entry,
          segments: [index],
          label: named.names[index] ?? `[${index}]`
        })),
        1,
        budget
      );
    }
    if (Array.isArray(raw)) {
      return buildSiblings(
        raw.map((entry, index) => ({ value: entry, segments: [index], label: `[${index}]` })),
        1,
        budget
      );
    }
  }
  if (column.type === "struct" && isPlainObject(raw)) {
    return buildSiblings(
      Object.keys(raw)
        .filter((key) => Object.prototype.hasOwnProperty.call(raw, key))
        .map((key) => ({ value: readProperty(raw, key), segments: [key], label: key })),
      1,
      budget
    );
  }
  if (raw === undefined) return [];
  return [createEntry(raw, [], column.name, 0, budget)];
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

interface NestedSiblingDescriptor {
  value: unknown;
  segments: NestedPathSegment[];
  label: string;
}

function buildSiblings(
  descriptors: readonly NestedSiblingDescriptor[],
  depth: number,
  budget: { remaining: number }
): NestedTreeEntry[] {
  const entries: NestedTreeEntry[] = [];
  for (let index = 0; index < descriptors.length; index += 1) {
    const descriptor = descriptors[index]!;
    if (budget.remaining <= 0) break;
    if (index < descriptors.length - 1 && budget.remaining === 1) {
      budget.remaining = 0;
      entries.push(truncatedEntry(descriptor.value, descriptor.segments, descriptor.label));
      break;
    }
    entries.push(createEntry(descriptor.value, descriptor.segments, descriptor.label, depth, budget));
  }
  return entries;
}

function truncatedEntry(value: unknown, segments: NestedPathSegment[], label: string): NestedTreeEntry {
  return {
    id: JSON.stringify(segments),
    segments,
    path: formatNestedPath(segments),
    label,
    value,
    display: "...",
    container: "scalar",
    children: []
  };
}

function createEntry(
  value: unknown,
  segments: NestedPathSegment[],
  label: string,
  depth: number,
  budget: { remaining: number }
): NestedTreeEntry {
  if (budget.remaining <= 0 || depth > maximumNestedDepth) {
    return truncatedEntry(value, segments, label);
  }
  budget.remaining -= 1;
  if (Array.isArray(value)) {
    if (depth >= maximumNestedDepth) {
      return truncatedEntry(value, segments, label);
    }
    const path = formatNestedPath(segments);
    const children = buildSiblings(
      value.map((child, index) => ({ value: child, segments: [...segments, index], label: `[${index}]` })),
      depth + 1,
      budget
    );
    return {
      id: JSON.stringify(segments),
      segments,
      path,
      label,
      value,
      display: `[${value.length.toLocaleString()} ${value.length === 1 ? "item" : "items"}]`,
      container: "array",
      children
    };
  }
  if (isPlainObject(value)) {
    if (depth >= maximumNestedDepth) {
      return truncatedEntry(value, segments, label);
    }
    const keys = Object.keys(value).filter((key) => Object.prototype.hasOwnProperty.call(value, key));
    const path = formatNestedPath(segments);
    const children = buildSiblings(
      keys.map((key) => ({
        value: readProperty(value, key),
        segments: [...segments, key],
        label: key
      })),
      depth + 1,
      budget
    );
    return {
      id: JSON.stringify(segments),
      segments,
      path,
      label,
      value,
      display: `{${keys.length.toLocaleString()} ${keys.length === 1 ? "field" : "fields"}}`,
      container: "object",
      children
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
    children: []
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
