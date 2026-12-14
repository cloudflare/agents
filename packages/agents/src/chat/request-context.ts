import { ROW_VALUE_BYTES, utf8Length } from "../internal/platform-limits";

/**
 * The session value the last request context is kept in. Under
 * `transcript:`, so a chat clear drops it.
 *
 * @internal
 */
export const CHAT_REQUEST_CONTEXT_KEY = "transcript:chat:request";

/**
 * `json` when it fits one row (`ROW_VALUE_BYTES`), else `null` with a
 * warning: a request context that large is kept in memory only.
 *
 * @internal
 */
export function storableRequestContext(json: string | null): string | null {
  if (json === null || json.length * 3 <= ROW_VALUE_BYTES) return json;
  if (utf8Length(json) <= ROW_VALUE_BYTES) return json;
  console.warn(
    `[agents/chat] The last request's client tools and body (${json.length} characters) are over the ${ROW_VALUE_BYTES}-byte row budget, so they are kept in memory only: after a restart, a server-started turn runs without them.`
  );
  return null;
}

/**
 * The stored form of a request context kept by an earlier release as two
 * JSON strings (`lastClientTools`, `lastBody`), or `null` when neither
 * holds anything. A malformed half is dropped.
 *
 * @internal
 */
export function requestContextFromLegacy(
  lastClientTools: string | undefined,
  lastBody: string | undefined
): string | null {
  const parse = (json: string | undefined): unknown => {
    try {
      return json ? JSON.parse(json) : undefined;
    } catch {
      return undefined;
    }
  };
  const clientTools = parse(lastClientTools);
  const body = parse(lastBody);
  const value: { clientTools?: unknown; body?: unknown } = {};
  if (Array.isArray(clientTools) && clientTools.length > 0) {
    value.clientTools = clientTools;
  }
  if (body && typeof body === "object") value.body = body;
  return Object.keys(value).length > 0 ? JSON.stringify(value) : null;
}
