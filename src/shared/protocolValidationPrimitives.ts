import type { ColumnReference, ColumnSchema, SessionDataShape } from "./protocol.generated";
import { columnTypes, typedCellKinds } from "./protocol.generated";
import { isRecord } from "./runtimeGuards";
import { hasAtMostViewValueTextCodePoints } from "./viewValueLimits";
import { hasAtMostStrictUtf8Bytes, isExtractStructFieldName } from "./extractStructFields";

export { hasAtMostStrictUtf8Bytes, isExtractStructFieldName };

export type UnknownRecord = Record<string, unknown>;
export type ValueGuard = (value: unknown) => boolean;

export const COLUMN_TYPES = new Set(columnTypes);
export const CELL_KINDS = new Set(typedCellKinds);
export const MAX_ROW_LABEL_CODE_POINTS = 1_024;

export function isDataShape(value: unknown): boolean {
  const candidate = exactRecord(value, ["rows", "columns"]);
  return candidate !== undefined && isNonNegativeInteger(candidate.rows) && isNonNegativeInteger(candidate.columns);
}

export function isSessionDataShape(value: unknown): value is SessionDataShape {
  const candidate = exactRecord(value, ["rows", "columns"]);
  return (
    candidate !== undefined &&
    (candidate.rows === null || isNonNegativeInteger(candidate.rows)) &&
    isNonNegativeInteger(candidate.columns)
  );
}

export function isColumnSchema(value: unknown): boolean {
  const candidate = exactRecord(value, ["id", "name", "position", "rawType", "type", "nullable"]);
  return (
    candidate !== undefined &&
    isNonEmptyString(candidate.id) &&
    isString(candidate.name) &&
    isNonNegativeInteger(candidate.position) &&
    isString(candidate.rawType) &&
    isEnumMember(candidate.type, COLUMN_TYPES) &&
    isBoolean(candidate.nullable)
  );
}

export function isColumnSchemaArray(value: unknown): value is ColumnSchema[] {
  if (!Array.isArray(value)) return false;
  const identities = new Set<string>();
  return value.every((column, position) => {
    if (!isColumnSchema(column)) return false;
    const candidate = column as { id: string; position: number };
    if (candidate.position !== position || identities.has(candidate.id)) return false;
    identities.add(candidate.id);
    return true;
  });
}

export function isColumnReference(value: unknown): value is ColumnReference {
  const candidate = exactRecord(value, ["id", "name"]);
  return candidate !== undefined && isNonEmptyString(candidate.id) && isString(candidate.name);
}

export function isUniqueColumnReferenceArray(value: unknown, allowEmpty: boolean): value is ColumnReference[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || !value.every(isColumnReference)) return false;
  return new Set(value.map((reference) => reference.id)).size === value.length;
}

export function isUniqueNonEmptyStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) return false;
  return new Set(value).size === value.length;
}

export function isCellValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    !Object.prototype.hasOwnProperty.call(value, "kind") ||
    !Object.prototype.hasOwnProperty.call(value, "display") ||
    !Object.prototype.hasOwnProperty.call(value, "isNull") ||
    !Object.prototype.hasOwnProperty.call(value, "isNaN")
  ) {
    return false;
  }
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (key !== "kind" && key !== "display" && key !== "isNull" && key !== "isNaN" && key !== "raw" && key !== "sign") {
      return false;
    }
  }
  return (
    isEnumMember(value.kind, CELL_KINDS) &&
    isString(value.display) &&
    isBoolean(value.isNull) &&
    isBoolean(value.isNaN) &&
    optional(value, "sign", (sign) => sign === -1 || sign === 1)
  );
}

export function exactRecord(
  value: unknown,
  required: readonly string[],
  optionalKeys: readonly string[] = []
): UnknownRecord | undefined {
  if (!isRecord(value)) return undefined;
  for (let index = 0; index < required.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, required[index]!)) return undefined;
  }
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (!required.includes(key) && !optionalKeys.includes(key)) return undefined;
  }
  return value;
}

export function isSessionRequest(candidate: UnknownRecord): boolean {
  return isString(candidate.sessionId) && isNonNegativeInteger(candidate.revision);
}

export function optional(record: UnknownRecord, key: string, guard: ValueGuard): boolean {
  return !Object.prototype.hasOwnProperty.call(record, key) || guard(record[key]);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isSingleCharacter(value: unknown): boolean {
  if (typeof value !== "string" || [...value].length !== 1) return false;
  const codePoint = value.codePointAt(0);
  return codePoint !== undefined && (codePoint < 0xd800 || codePoint > 0xdfff);
}

export function isCsvSyntaxCharacter(value: unknown): boolean {
  return isSingleCharacter(value) && value !== "\0" && value !== "\r" && value !== "\n";
}

export function isBoundedExportEncoding(value: unknown): boolean {
  return isNonEmptyTrimmedString(value) && [...value].length <= 64;
}

export function isNullableString(value: unknown): boolean {
  return value === null || isString(value);
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isInteger(value: unknown): value is number {
  return Number.isInteger(value);
}

export function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function isByExampleSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && !Object.is(value, -0);
}

export function isNonNegativeByExampleSafeInteger(value: unknown): value is number {
  return isByExampleSafeInteger(value) && value >= 0;
}

export function isPositiveByExampleSafeInteger(value: unknown): value is number {
  return isByExampleSafeInteger(value) && value >= 1;
}

export function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1;
}

export function isBoundedPageSize(value: unknown): value is number {
  return isPositiveInteger(value) && value <= 10_000;
}

export function isBoundedColumnLimit(value: unknown): value is number {
  return isPositiveInteger(value) && value <= 256;
}

export function isEnumMember(value: unknown, values: ReadonlySet<string>): value is string {
  return typeof value === "string" && values.has(value);
}

export function isOneOf(value: unknown, values: readonly string[]): boolean {
  return typeof value === "string" && values.includes(value);
}

export function isArrayOf(value: unknown, guard: ValueGuard): boolean {
  return Array.isArray(value) && value.every(guard);
}

export function isJsonScalar(value: unknown): value is string | number | boolean | null {
  return value === null || isString(value) || isBoolean(value) || isFiniteNumber(value);
}

export function isBoundedViewValue(value: unknown): boolean {
  return isJsonValue(value) && (typeof value !== "string" || hasAtMostViewValueTextCodePoints(value));
}

export function hasAtMostCodePoints(value: string, maximum: number): boolean {
  if (value.length <= maximum) return true;
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
    if (count > maximum) return false;
  }
  return true;
}

export function isSafeJsonNumber(value: unknown): value is number {
  return isFiniteNumber(value) && !Object.is(value, -0) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

export function strictUtf8ByteLength(value: string, maximum: number): number | undefined {
  let byteLength = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) return undefined;
      const lowSurrogate = value.charCodeAt(index + 1);
      if (lowSurrogate < 0xdc00 || lowSurrogate > 0xdfff) return undefined;
      byteLength += 4;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return undefined;
    } else {
      byteLength += 3;
    }
    if (byteLength > maximum) return byteLength;
  }
  return byteLength;
}

export function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (isJsonScalar(value)) return true;
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  return isRecord(value) && Object.values(value).every((item) => isJsonValue(item, depth + 1));
}
