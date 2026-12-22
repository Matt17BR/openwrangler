export function hasAtMostStrictUtf8Bytes(value: string, maximumBytes: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const trailing = value.charCodeAt(index + 1);
      if (trailing < 0xdc00 || trailing > 0xdfff) return false;
      bytes += 4;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    } else if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
    if (bytes > maximumBytes) return false;
  }
  return true;
}

export function isExtractStructFieldName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    !/[\r\n]/u.test(value) &&
    hasAtMostStrictUtf8Bytes(value, 1024)
  );
}

export function isExtractStructFieldMappings(
  value: unknown
): value is readonly { readonly field: string; readonly newColumn: string }[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) return false;
  const fields = new Set<string>();
  const outputs = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      !isExtractStructFieldName((item as { field?: unknown }).field) ||
      !isExtractStructFieldName((item as { newColumn?: unknown }).newColumn)
    ) {
      return false;
    }
    const { field, newColumn } = item as { field: string; newColumn: string };
    if (fields.has(field) || outputs.has(newColumn)) return false;
    fields.add(field);
    outputs.add(newColumn);
  }
  return true;
}
