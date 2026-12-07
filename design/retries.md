# Retries

This document describes the retry system in the Agents SDK: how it works, where it is used, the key decisions made, and alternatives considered.

## Problem

Agents interact with external services and Cloudflare platform APIs that can fail transiently: Durable Object RPCs, Workflow operations, MCP server connections, and user-defined callbacks in queues and schedules. Without structured retries, every failure is either fatal or requires developers to hand-roll retry logic with inconsistent patterns.

The `cloudflare/actors` library includes well-tested retry primitives (`tryN`, `jitterBackoff`, `isErrorRetryable`). We wanted to bring similar reliability to the Agents SDK while keeping the API surface small and the implementation internal until the patterns prove out.

## Architecture

### Public API

**`this.retry(fn, options?)`** on the `Agent` class. Retries all errors by default. Accepts an optional `shouldRetry` predicate to bail early on non-retryable errors. The predicate signature is `(err: unknown, nextAttempt: number) => boolean` — the `nextAttempt` parameter enables attempt-aware retry decisions (e.g. "retry rate-limit errors up to 3 times but only once for everything else"). The predicate is defined as an intersection with `RetryOptions` rather than a separate type — this keeps the type surface minimal while making `shouldRetry` unavailable on `queue()`/`schedule()` via IDE autocomplete (since those accept plain `RetryOptions`).

## Key decisions

### Why full jitter for `tryN`, and equal jitter for the durable retries?

Full jitter (`random(0, cap)`) has the best p99 latency characteristics for high-contention scenarios according to the [AWS analysis](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/). The implementation is also the simplest — a single `Math.random()` call. The durable retries (a recovery hook, chat recovery, a Tasks step, Think deliveries) use equal jitter instead: a wait near zero would retry a failing piece of work at once, and until the cap each wait is longer than the one before, which tests of those backoffs rely on. At the cap, waits vary within `[maxMs / 2, maxMs)`.

### Why `shouldRetry` instead of retrying everything?

Durable Object overload errors (`retryable: true` + `overloaded: true`) should not be retried — they indicate the DO is rejecting work to protect itself. Retrying would make congestion worse. For workflow operations, we use `isErrorRetryable` to respect this. For user callbacks and MCP connections, we retry all errors because we cannot know what kind of error the user's code will throw.

The internal `TryNOptions.shouldRetry` and the public `this.retry()`'s `shouldRetry` use the same name and compatible signatures: `(err: unknown, nextAttempt: number) => boolean`. The `nextAttempt` parameter allows attempt-aware decisions. Functions that only care about the error (like `isErrorRetryable`) work as-is — extra arguments are ignored.

### Why store retry options in the DB instead of in memory?

Schedules and queues survive agent restarts (hibernation). If retry options were in memory, they would be lost when the DO hibernates and wakes up. Storing them as JSON in a `retry_options TEXT` column ensures they persist alongside the task.

### Why `this.retry()` retries all errors by default?

The method is designed for user code — calling external APIs, fetching data, sending notifications. These operations fail with generic `Error` objects or network errors that do not have a `retryable` property. Requiring a `shouldRetry` predicate would add friction for the 90% case.

For the 10% case where selective retry is needed, `this.retry()` accepts an optional `shouldRetry` predicate:

```typescript
await this.retry(
  async () => {
    const res = await fetch(url);
    if (!res.ok) throw new HttpError(res.status);
    return res.json();
  },
  {
    shouldRetry: (err, nextAttempt) => {
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        return false; // 4xx: don't retry
      }
      return true; // 5xx, network errors: retry
    }
  }
);
```

`shouldRetry` is only available on `this.retry()`, not on `schedule()`/`queue()`, because functions cannot be serialized to SQLite. For scheduled/queued tasks, handle non-retryable errors inside the callback.

### Why not adopt `tryWhile` from cloudflare/actors?

The actors library has a `tryWhile(condition, fn)` that retries as long as a condition function returns true. We dropped it because:

1. `tryN` with `shouldRetry` covers the same use case more safely (bounded attempts)
2. `tryWhile` with a bug in the condition function retries forever
3. Internal-only usage does not need the flexibility

### A retry after a reset needs a new stub

Once a Durable Object is reset (`ctx.abort()`, a crash, the memory-limit breaker, a code update), every call through a stub obtained before the reset rejects with the same error, on that request and on later ones. A new stub from the namespace works at once. An error the callee throws itself does not break a stub. (Measured on a deployed Worker, 22 Nov 2026.)

So code that retries a call, or keeps a stub for a long time, must open a new stub after a failure.

## Tradeoffs

**Queue callbacks still dequeue on failure.** After all retry attempts are exhausted, the task is dequeued. We do not have a dead-letter queue. If a task fails permanently, it is logged and routed through `onError()`, but the item is removed. This matches the existing behavior (before retries, tasks were dequeued immediately after one attempt). A dead-letter mechanism could be added later.

**No circuit breaker.** If an external service is down, retry attempts will consume wall-clock time (up to `maxAttempts * maxDelayMs`). For queue and schedule execution, this delays subsequent tasks. A circuit breaker pattern could short-circuit retries after repeated failures, but adds significant complexity. Deferred for now.

**Retry delays block the event loop.** `tryN` uses `setTimeout` between attempts. During this time, the DO is awake but idle. For short delays (100ms–3s) this is acceptable. For longer delays, consider using `schedule()` to retry at a future time instead of blocking. Queue retries are head-of-line blocking — one failing item's retries delay all subsequent items. If independent retry is needed, use `this.retry()` inside the callback instead of per-task retry options.
