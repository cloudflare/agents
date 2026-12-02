import { describe, expect, it } from "vitest";
import {
  chatRecoveryBackoffSeconds,
  retryAfterSeconds
} from "../recovery-backoff";

describe("transient recovery backoff", () => {
  it("doubles per retry, capped at 30s, jittered within the upper half", () => {
    const ceilings = [1, 2, 4, 16, 30, 30];
    [1, 2, 3, 5, 6, 12].forEach((retries, i) => {
      for (let n = 0; n < 200; n++) {
        const seconds = chatRecoveryBackoffSeconds(retries);
        expect(seconds).toBeGreaterThanOrEqual(ceilings[i] / 2);
        expect(seconds).toBeLessThan(ceilings[i]);
      }
    });
  });

  it("waits at least Retry-After, capped at 60s", () => {
    expect(chatRecoveryBackoffSeconds(1, 7)).toBe(7);
    expect(chatRecoveryBackoffSeconds(1, 600)).toBe(60);
    for (let n = 0; n < 200; n++) {
      const seconds = chatRecoveryBackoffSeconds(4, 2);
      expect(seconds).toBeGreaterThanOrEqual(4);
      expect(seconds).toBeLessThan(8);
    }
  });

  it("reads retry-after-ms only when it is a plain number", () => {
    const ms = (value: string, fallback?: string) =>
      retryAfterSeconds({
        responseHeaders: {
          "retry-after-ms": value,
          ...(fallback !== undefined && { "retry-after": fallback })
        }
      });
    expect(ms("1500")).toBe(2);
    expect(ms("1500.25")).toBe(2);
    // Surrounding whitespace is not part of the value.
    expect(ms(" 1500 ")).toBe(2);
    // Anything else is not a delay: the seconds header is read instead.
    expect(ms("12abc", "9")).toBe(9);
    expect(ms("abc12", "9")).toBe(9);
    expect(ms("1.x", "9")).toBe(9);
    expect(ms("soon", "9")).toBe(9);
    expect(ms("12abc")).toBeUndefined();
  });

  it("reads only the header it is looking for, and only a string value", () => {
    expect(
      retryAfterSeconds({
        responseHeaders: { "x-request-id": "5000", "retry-after": "3" }
      })
    ).toBe(3);
    expect(
      retryAfterSeconds({ responseHeaders: { "retry-after": 3 } })
    ).toBeUndefined();
  });

  it("reads the header inside the error the AI SDK throws once its own retries are used up", () => {
    const call = (seconds: string) => ({
      name: "AI_APICallError",
      statusCode: 429,
      responseHeaders: { "retry-after": seconds }
    });
    // A RetryError has no `cause`: the provider's errors are in `lastError`
    // and `errors`.
    expect(
      retryAfterSeconds({
        name: "AI_RetryError",
        reason: "maxRetriesExceeded",
        errors: [call("2"), call("4"), call("9")],
        lastError: call("9")
      })
    ).toBe(9);
    // The newest attempt that carries a header wins.
    expect(
      retryAfterSeconds({ errors: [call("2"), call("4"), { name: "Other" }] })
    ).toBe(4);
    // Wrapped once more, as a host's own error.
    expect(
      retryAfterSeconds({ cause: { lastError: { cause: call("6") } } })
    ).toBe(6);
  });

  it("stops on an error that wraps itself", () => {
    const loop: { lastError?: unknown; errors?: unknown[] } = {};
    loop.lastError = loop;
    loop.errors = [loop];
    expect(retryAfterSeconds(loop)).toBeUndefined();
  });

  it("reads Retry-After from response headers, headers or the cause chain", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryAfterSeconds({ responseHeaders: { "Retry-After": "3" } })).toBe(
      3
    );
    expect(
      retryAfterSeconds({ headers: new Headers({ "retry-after": "1.2" }) })
    ).toBe(2);
    expect(
      retryAfterSeconds(
        new Error("wrapped", {
          cause: {
            responseHeaders: { "retry-after": "Thu, 01 Jan 2026 00:00:09 GMT" }
          }
        }),
        now
      )
    ).toBe(9);
    expect(
      retryAfterSeconds({ responseHeaders: { "retry-after": "soon" } })
    ).toBe(undefined);
    expect(retryAfterSeconds(new Error("no headers"))).toBeUndefined();
  });
});
