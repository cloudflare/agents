/**
 * How long a chat turn waits before it tries a failed model call again:
 * exponential backoff, and a provider's `Retry-After` when it sent one.
 */
import { backoffDelay } from "../retries";

/** Cap on the exponential backoff between transient-error recoveries. */
export const CHAT_RECOVERY_MAX_BACKOFF_SECONDS = 30;

/** Cap on a provider `Retry-After` honored for a rate-limited recovery. */
export const CHAT_RECOVERY_MAX_RETRY_AFTER_SECONDS = 60;

/**
 * Delay before the `retries`-th transient-error recovery: exponential backoff
 * capped at {@link CHAT_RECOVERY_MAX_BACKOFF_SECONDS}. A provider
 * `retryAfterSeconds` (rate limits) extends it, capped at
 * {@link CHAT_RECOVERY_MAX_RETRY_AFTER_SECONDS}.
 */
export function chatRecoveryBackoffSeconds(
  retries: number,
  retryAfterSeconds?: number
): number {
  const backoff =
    backoffDelay(retries, {
      baseMs: 1000,
      maxMs: CHAT_RECOVERY_MAX_BACKOFF_SECONDS * 1000
    }) / 1000;
  if (retryAfterSeconds === undefined) return backoff;
  return Math.min(
    Math.max(backoff, retryAfterSeconds),
    CHAT_RECOVERY_MAX_RETRY_AFTER_SECONDS
  );
}

/**
 * How long a provider asked the caller to wait before retrying, in whole
 * seconds. Reads `responseHeaders` (AI SDK `APICallError`) or `headers` on
 * the error, then on the errors it wraps: `lastError` and `errors` (AI SDK
 * `RetryError`, thrown once its own retries are used up; the newest attempt
 * is read first) and `cause`. `retry-after-ms` (milliseconds) wins over
 * `retry-after`, which is delta-seconds or an HTTP date. `undefined` when
 * absent or unparseable.
 */
export function retryAfterSeconds(
  error: unknown,
  now: number = Date.now()
): number | undefined {
  return retryAfterIn(error, now, new Set()).seconds;
}

/**
 * `found` separates "this error carries the header, and it does not parse"
 * (stop there, as the newest answer) from "no header here, keep looking".
 */
function retryAfterIn(
  error: unknown,
  now: number,
  seen: Set<object>
): { found: boolean; seconds?: number } {
  if (error == null || typeof error !== "object") return { found: false };
  // An error that wraps itself, directly or further down, is read once.
  if (seen.has(error)) return { found: false };
  seen.add(error);
  const record = error as {
    responseHeaders?: unknown;
    headers?: unknown;
    lastError?: unknown;
    errors?: unknown;
    cause?: unknown;
  };
  for (const headers of [record.responseHeaders, record.headers]) {
    const milliseconds = readHeader(headers, "retry-after-ms");
    if (milliseconds !== undefined && /^\d+(\.\d+)?$/.test(milliseconds)) {
      return { found: true, seconds: Math.ceil(Number(milliseconds) / 1000) };
    }
    const value = readHeader(headers, "retry-after");
    if (value !== undefined) {
      return { found: true, seconds: parseRetryAfter(value, now) };
    }
  }
  const wrapped = [
    record.lastError,
    ...(Array.isArray(record.errors) ? [...record.errors].reverse() : []),
    record.cause
  ];
  for (const inner of wrapped) {
    const result = retryAfterIn(inner, now, seen);
    if (result.found) return result;
  }
  return { found: false };
}

function readHeader(headers: unknown, header: string): string | undefined {
  if (headers == null || typeof headers !== "object") return undefined;
  if (headers instanceof Headers) {
    // `Headers` strips the whitespace around a value itself.
    return headers.get(header) ?? undefined;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === header && typeof value === "string") {
      return value.trim();
    }
  }
  return undefined;
}

function parseRetryAfter(value: string, now: number): number | undefined {
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed));
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - now) / 1000));
}
