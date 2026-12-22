/** Count UTF-8 without allocating a second payload-sized buffer. */
const encoder = new TextEncoder();
const CHUNK = 8192;

export function byteLength(text: string): number {
  if (text.length < CHUNK) {
    return /[\u0080-\uffff]/.test(text)
      ? encoder.encode(text).length
      : text.length;
  }
  const buffer = new Uint8Array(CHUNK);
  let bytes = 0;
  for (let index = 0; index < text.length;) {
    // encodeInto never consumes half a surrogate pair.
    const { read, written } = encoder.encodeInto(
      text.slice(index, index + CHUNK),
      buffer
    );
    index += read;
    bytes += written;
  }
  return bytes;
}

/** Bytes inside the quotes of a JSON string. A lower bound suffices above limit. */
export function escapedBytes(text: string, limit = Infinity): number {
  if (text.length > limit) return text.length;
  if (text.length < CHUNK) return byteLength(JSON.stringify(text)) - 2;
  // Printable ASCII other than quotes and backslashes needs no escaping.
  if (!/["\\\p{Cc}\P{ASCII}]/u.test(text)) return text.length;
  let bytes = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + CHUNK, text.length);
    const last = text.charCodeAt(end - 1);
    // Don't turn a surrogate pair into two JSON escapes.
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    bytes += byteLength(JSON.stringify(text.slice(start, end))) - 2;
    start = end;
  }
  return bytes;
}

export type SizedJSON = string | { omittedBytes: number };
export const jsonBytes = (value: SizedJSON) =>
  typeof value === "string" ? byteLength(value) : value.omittedBytes;

/**
 * Let JSON.stringify handle object traversal, escaping and toJSON exactly
 * once. Once string values alone exceed the budget, count them in place
 * of empty strings. The remaining JSON accounts for keys and punctuation.
 * Callers still check the final size, including any outer JSON escaping.
 */
export function measureJSON(
  value: unknown,
  budget: number
): SizedJSON | undefined {
  let skipped = 0;
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string") {
        budget -= item.length;
        if (budget < 0) {
          skipped += escapedBytes(item);
          return "";
        }
      }
      return item;
    });
    return skipped ? { omittedBytes: byteLength(json) + skipped } : json;
  } catch {
    return undefined;
  }
}
