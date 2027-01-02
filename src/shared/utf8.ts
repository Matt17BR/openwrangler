/** Zero-allocation UTF-8 byte length matching TextEncoder (replacing unpaired surrogates with U+FFFD). */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Zero-allocation Unicode code-point counter and prefix truncator. */
export function truncateCodePoints(
  value: string,
  maximum: number
): { text: string; truncated: boolean; length: number } {
  let count = 0;
  let cutoff = value.length;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (count === maximum) cutoff = index;
    count += 1;
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
  }
  if (count <= maximum) return { text: value, truncated: false, length: count };
  return { text: `${value.slice(0, cutoff)}…`, truncated: true, length: count };
}

export function exceedsCodePointLimit(value: string, maximum: number): boolean {
  if (value.length <= maximum) return false;
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    count += 1;
    if (count > maximum) return true;
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
  }
  return false;
}
