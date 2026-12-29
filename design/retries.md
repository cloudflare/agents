> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Retries

This document describes the retry system in the Agents SDK: how it works, where it is used, the key decisions made, and alternatives considered.

## Problem

Agents interact with external services and Cloudflare platform APIs that can fail transiently: Durable Object RPCs, Workflow operations, MCP server connections, and user-defined callbacks in queues and schedules. Without structured retries, every failure is either fatal or requires developers to hand-roll retry logic with inconsistent patterns.

The `cloudflare/actors` library includes well-tested retry primitives (`tryN`, `jitterBackoff`, `isErrorRetryable`). We wanted to bring similar reliability to the Agents SDK while keeping the API surface small and the implementation internal until the patterns prove out.

## Design goals

1. **Internal first** — the retry primitives (`tryN`, `backoffDelay`, `isErrorRetryable`, `validateRetryOptions`) live in `src/retries.ts` and are not re-exported from the package entry point. Only the `RetryOptions` type is re-exported for TypeScript consumers. The primitives are implementation details that can change without a breaking change.
2. **Public `this.retry()`** — a single user-facing method on the `Agent` class for ad-hoc retry logic. Thin wrapper over the internals.
3. **Per-call-site configurability** — `schedule()`, `scheduleEvery()`, and `queue()` accept an optional `{ retry?: RetryOptions }` parameter so developers can tune retry behavior per task.
4. **Backward compatible** — all new parameters are optional. Existing code works unchanged. Schema migrations use `ADD COLUMN IF NOT EXISTS` pattern.
5. **Sensible defaults** — 3 attempts, 100ms base delay, jittered exponential backoff. No configuration needed for the common case.
6. **Class-level defaults** — override defaults for an entire agent via `static options = { retry: { ... } }`, following the existing static-options pattern used by `sendIdentityOnConnect` and recovery settings.

## Architecture

### Core primitives (`src/retries.ts`)

Three functions, one type:

| Export                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RetryOptions`                                       | Interface: `{ maxAttempts?, baseDelayMs?, maxDelayMs? }`                                                                                                                                                                                                                                                                                                                                |
| `backoffDelay(attempt, { baseMs, maxMs?, jitter? })` | The one backoff formula in the SDK: `min(baseMs * 2^(attempt-1), maxMs)`, spread over `[delay / 2, delay)` by default ("equal jitter": each wait is at least half the delay and, until the cap, longer than the one before), over `[0, delay)` with `jitter: "full"`, or exact with `jitter: false` ([AWS](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)). |
| `tryN(n, fn, options?)`                              | Retry `fn` up to `n` total attempts. Accepts optional `shouldRetry` predicate to bail early on non-retryable errors.                                                                                                                                                                                                                                                                    |
| `validateRetryOptions(options, defaults?)`           | Eagerly validate retry config. When `defaults` are provided, resolves partial options against them before cross-field checks.                                                                                                                                                                                                                                                           |
| `isErrorRetryable(err)`                              | Returns `true` if the error has `retryable: true` but is not an overloaded Durable Object error. Follows [CF best practices](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/).                                                                                                                                                                         |

`tryN` is the only retry loop. Everything else composes on top of it.

Every exponential backoff in `agents` and Think calls `backoffDelay`: `tryN` (full jitter, first retry up to `2 * baseDelayMs`, as documented) and Durable Object routing retries (full jitter, as before), then with the default equal jitter a fiber's failing recovery hook, chat transient-error recovery, a Tasks step with `backoff: "exponential"`, and Think's workflow-notification and messenger-reply retries. Two sites pass `jitter: false`, each for a stated reason: the job driver's backoff for a job whose attempts ran out (it must never come sooner than the deadman delay, and one object's crash loop is not a shared retry), and the facet drive recheck (it is recomputed from a stored count on every check, so the same count must give the same time). A facet's in-memory retry of its wake report to the root uses the default equal jitter. `ThinkHarness`'s recovery backoff calls it too (equal jitter), as a sleep of the operation's Tasks run. The other harness backoffs (`harness/pi`, `harness/container`) still have their own formulas and move with the harnesses onto Tasks.

### Input validation

Validation is designed to fail fast and fail clearly:

- **`validateRetryOptions(options, defaults?)`** runs at enqueue/schedule/`this.retry()` time. It checks individual field ranges, enforces integer `maxAttempts`, and validates cross-field constraints (`baseDelayMs <= maxDelayMs`) after resolving against defaults. This means `{ baseDelayMs: 5000 }` against default `maxDelayMs: 3000` throws immediately instead of failing minutes later at execution time.
- **`tryN` also validates** its inputs with `Number.isFinite()` checks — guarding against `NaN` and `Infinity` that could produce zero-delay retries. Error messages are consistent between both validation paths (e.g. "retry.maxAttempts must be >= 1").

### Public API

**`this.retry(fn, options?)`** on the `Agent` class. Retries all errors by default. Accepts an optional `shouldRetry` predicate to bail early on non-retryable errors. The predicate signature is `(err: unknown, nextAttempt: number) => boolean` — the `nextAttempt` parameter enables attempt-aware retry decisions (e.g. "retry rate-limit errors up to 3 times but only once for everything else"). The predicate is defined as an intersection with `RetryOptions` rather than a separate type — this keeps the type surface minimal while making `shouldRetry` unavailable on `queue()`/`schedule()` via IDE autocomplete (since those accept plain `RetryOptions`).

**`RetryOptions`** type is re-exported from the package for TypeScript consumers who want to type their options objects.

**`{ retry?: RetryOptions }`** parameter on `queue()`, `schedule()`, and `scheduleEvery()`. Stored as JSON in a `retry_options TEXT` column. Read back at execution time and passed to `tryN`. Retry options are **validated eagerly** at enqueue/schedule time via `validateRetryOptions()` with class-level defaults as the second argument — invalid values like `maxAttempts: 0`, `baseDelayMs: -1`, or `baseDelayMs` exceeding the resolved `maxDelayMs` all throw immediately.

### Integration points

| Location                                                | What is retried             | `shouldRetry`      | Defaults                        |
| ------------------------------------------------------- | --------------------------- | ------------------ | ------------------------------- |
| Queue capability (`queue/queue.ts`)                     | Queue callback execution    | All but resets     | 3 attempts, 100ms base, 3s max  |
| Scheduler (`schedules/scheduler.ts`)                    | Schedule callback execution | All but resets     | 3 attempts, 100ms base, 3s max  |
| `terminateWorkflow()`                                   | `instance.terminate()`      | `isErrorRetryable` | 3 attempts, 200ms base, 3s max  |
| `pauseWorkflow()`                                       | `instance.pause()`          | `isErrorRetryable` | 3 attempts, 200ms base, 3s max  |
| `resumeWorkflow()`                                      | `instance.resume()`         | `isErrorRetryable` | 3 attempts, 200ms base, 3s max  |
| `restartWorkflow()`                                     | `instance.restart()`        | `isErrorRetryable` | 3 attempts, 200ms base, 3s max  |
| `sendEventToWorkflow()`                                 | `instance.sendEvent()`      | `isErrorRetryable` | 3 attempts, 200ms base, 3s max  |
| MCP server registry `bringUp` (`mcp/client/servers.ts`) | Server reconnection         | All but final ones | Per-server config or 3/500ms/5s |
| MCP `establishConnection()`                             | Post-OAuth connection       | All but final ones | Per-server config or 3/500ms/5s |

Workflow operations use `isErrorRetryable` because they are DO RPC calls where we can distinguish transient errors from permanent failures. Queue/schedule callbacks and MCP connections retry nearly all errors because the failure modes are broader and user-defined. The exceptions: Lifecycle's job driver, which runs both kinds of callback, does not retry one in place after a Durable Object reset (a code update or a storage reset) or a memory-limit reset, because the isolate is going away; the job is kept and a later invocation runs it. An MCP connection whose authorization was refused, or whose failure was recorded as final (the step-up limit, say), is not retried.

MCP retry config is stored in the `server_options` JSON column alongside `client` and `transport` options, so it persists across hibernation. Developers configure it via `addMcpServer(name, url, { retry: { ... } })` or `registerServer(id, { ..., retry: { ... } })`.

### Observability

Queue and schedule retry attempts emit observability events:

- `queue:retry` — emitted before each retry attempt in the Queue capability, with `callback`, `id`, `attempt`, and `maxAttempts` in the payload.
- `schedule:retry` — emitted before each retry attempt in Scheduler, with the same payload shape.

These events are only emitted for attempts > 1 (the first attempt is not a "retry"). They use the existing `this.observability?.emit()` pattern, so they appear in the observability stream alongside `schedule:execute` and other events. This enables users to monitor retry behavior in dashboards and logs.

### Performance

`_resolvedOptions` is cached after first access. Static options never change during the lifetime of a DO instance, so the resolved options object is computed once and reused. This avoids allocating a new object on every queue callback, schedule callback, or `this.retry()`.

A shared `resolveRetryConfig()` helper merges per-task options with class-level defaults. The Queue capability, Scheduler and declared schedules all use it, so the merge logic isn't duplicated.

## Key decisions

### Why full jitter for `tryN`, and equal jitter for the durable retries?

Full jitter (`random(0, cap)`) has the best p99 latency characteristics for high-contention scenarios according to the [AWS analysis](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/). The implementation is also the simplest — a single `Math.random()` call. The durable retries (a recovery hook, chat recovery, a Tasks step, Think deliveries) use equal jitter instead: a wait near zero would retry a failing piece of work at once, and until the cap each wait is longer than the one before, which tests of those backoffs rely on. At the cap, waits vary within `[maxMs / 2, maxMs)`.

### Why `shouldRetry` instead of retrying everything?

Durable Object overload errors (`retryable: true` + `overloaded: true`) should not be retried — they indicate the DO is rejecting work to protect itself. Retrying would make congestion worse. For workflow operations, we use `isErrorRetryable` to respect this. For user callbacks and MCP connections, we retry nearly all errors (the exceptions are listed under the table above) because we cannot know what kind of error the user's code will throw.

The internal `TryNOptions.shouldRetry` and the public `this.retry()`'s `shouldRetry` use the same name and compatible signatures: `(err: unknown, nextAttempt: number) => boolean`. The `nextAttempt` parameter allows attempt-aware decisions. Functions that only care about the error (like `isErrorRetryable`) work as-is — extra arguments are ignored.

### Why store retry options in the DB instead of in memory?

Schedules and queues survive agent restarts (hibernation). If retry options were in memory, they would be lost when the DO hibernates and wakes up. Storing them as JSON in a `retry_options TEXT` column ensures they persist alongside the task.

### Class-level default retry config

Retry defaults are part of the existing `static options` pattern on the Agent class:

```typescript
class MyAgent extends Agent {
  static options = {
    retry: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 5000 }
  };
}
```

This was added to `DEFAULT_AGENT_STATIC_OPTIONS` alongside `hibernate`, `sendIdentityOnConnect`, and `hungScheduleTimeoutSeconds`. The `_resolvedOptions` getter merges the user's partial overrides with built-in defaults and caches the result, so `{ retry: { maxAttempts: 10 } }` only overrides `maxAttempts` while keeping `baseDelayMs` and `maxDelayMs` at their defaults.

The type system enforces this correctly: `AgentStaticOptions.retry` is typed as `RetryOptions` (all fields optional), while `ResolvedAgentOptions.retry` is `Required<RetryOptions>` (all fields required, filled from defaults). Per-call-site options always take priority over class-level defaults.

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

So code that retries a call, or keeps a stub for a long time, must open a new stub after a failure:

- `getAgentByName` opens a new stub for every attempt of its startup call, so `routingRetry` can get past a reset. `routeAgentRequest` already did this.
- `AgentWorkflow` keeps its `agent` stub for the whole run. `this.agent` renews itself after a failed call (`stub-renewal.ts`): the failed call still rejects, and the step's own retry reaches the restarted Agent. A renewed stub starts the Agent (`__unsafe_ensureInitialized`) before its first call, because native RPC reaches a synchronous method without running startup. Property reads (`await this.agent.someGetter`) go to the current stub's own RPC property, so they behave as on a plain stub.
- A callback an `AgentWorkflow` run sends outside a step (`reportProgress()` and the other `notifyAgent` calls) is made once more on the renewed stub when it failed only because the stub was renewed, since nothing else retries it; callbacks are idempotent. An error thrown by the Agent's own code arrives with `remote: true`, renews nothing and is not repeated.
- The MCP RPC client transport (`mcp/rpc.ts`) drops its stub after a failed send; the next send opens a new one through `getAgentByName` with the same props. `McpAgent` stores the client's initialize request on the RPC path, as the HTTP transports already did, so a server restarted after a reset or an eviction replays the handshake and keeps what the client negotiated.

## Schema migration

Queue items and schedules are jobs in Lifecycle's `cf_agents_jobs` table, and their retry options are its `retry_options` column. On start, rows from the older `cf_agents_queues` and `cf_agents_schedules` tables are moved into it and the old tables are dropped.

## Tradeoffs

**Queue callbacks still dequeue on failure.** After all retry attempts are exhausted, the task is dequeued. We do not have a dead-letter queue. If a task fails permanently, it is logged and routed through `onError()`, but the item is removed. This matches the existing behavior (before retries, tasks were dequeued immediately after one attempt). A dead-letter mechanism could be added later.

**No circuit breaker.** If an external service is down, retry attempts will consume wall-clock time (up to `maxAttempts * maxDelayMs`). For queue and schedule execution, this delays subsequent tasks. A circuit breaker pattern could short-circuit retries after repeated failures, but adds significant complexity. Deferred for now.

**Retry delays block the event loop.** `tryN` uses `setTimeout` between attempts. During this time, the DO is awake but idle. For short delays (100ms–3s) this is acceptable. For longer delays, consider using `schedule()` to retry at a future time instead of blocking. Queue retries are head-of-line blocking — one failing item's retries delay all subsequent items. If independent retry is needed, use `this.retry()` inside the callback instead of per-task retry options.

## Testing

Unit tests in `packages/agents/src/tests/retries.test.ts`:

- `backoffDelay`: value range, increasing upper bound with attempt number
- `isDurableObjectCodeUpdateReset`, `isDurableObjectStorageReset`, `isDurableObjectMemoryLimitReset` and `isPlatformTransientError`
- `tryN`: success on first attempt, success after transient failures, exhaust attempts, `shouldRetry` bail-out, `shouldRetry` receives nextAttempt, attempt number passed to fn, invalid inputs (zero, NaN, Infinity), fractional n floors to integer, n=1 behavior
- `validateRetryOptions`: valid options, maxAttempts < 1, non-integer maxAttempts, non-finite maxAttempts, baseDelayMs/maxDelayMs <= 0, cross-field baseDelayMs > maxDelayMs, single-field without defaults, resolution against defaults
- `isErrorRetryable`: retryable non-overloaded errors, non-retryable errors, overloaded message variants, overloaded property, non-object errors

Integration tests in `packages/agents/src/tests/retry-integration.test.ts`:

- `this.retry()`: succeed on first attempt, succeed after transient failures, exhaust retries
- `shouldRetry`: transient errors succeed, permanent errors bail early, receives next attempt number
- `queue()` with retry: retries and succeeds, persists retry options on single items, persists retry options on multiple items via `getQueues`
- `schedule()` with retry: retries and succeeds, persists retry options
- Eager validation: rejects invalid options on queue/schedule, rejects cross-field invalid options resolved against defaults, rejects fractional maxAttempts
- Class-level defaults: uses class-level maxAttempts, exhausts after class-level maxAttempts, per-call override
