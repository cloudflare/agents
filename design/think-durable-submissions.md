# Think Durable Submissions

Durable programmatic chat turns for `Think`, exposed through
`submitMessages()`.

**Status:** implemented.

## Problem

`saveMessages()` injects messages and waits for the model turn to finish. That
is convenient inside an agent, but it is a poor fit for external RPC callers:

1. The caller can time out before the model finishes.
2. After a timeout, the caller cannot tell whether the turn was accepted.
3. Retrying can duplicate user messages or run the same external job twice.

The missing primitive is durable acceptance: persist the intent to run a chat
turn, return quickly, and process the turn later through the normal Think chat
path.

## Goals

- Give RPC callers a durable `accepted` boundary before model execution.
- Preserve Think's existing Session, turn queue, streaming, cancellation, and
  chat recovery semantics.
- Make retries safe through caller-provided idempotency keys.
- Keep the API narrow enough that users can reason about it without learning
  workflows.

## Non-goals

- This does not replace `saveMessages()`. `saveMessages()` remains the direct,
  blocking helper for in-process work that wants the final result.
- This does not replace workflows. Workflows are still the right tool for
  multi-step business processes, long-running external side effects, and
  orchestration across agents or services.
- This does not store callbacks or closures. Durable submissions only accept a
  concrete `UIMessage[]`, because the work must be serializable before it runs.

## Reset and Cancellation

All completion paths use conditional updates against `status = 'running'`.
That invariant is what prevents late stream completion, recovery completion, or
error handling from overwriting `aborted` or `skipped`.

## Retention

Terminal rows are retained until the application deletes them. This is
deliberate: callers often need a durable status ledger after the original RPC
has returned.

## Why This Lives in Think

The durable submission API is chat-specific:

- It persists `UIMessage[]`.
- It appends to Think's Session store.
- It runs the Think turn queue and inference loop.
- It coordinates with Think chat recovery and stream metadata.

The base `Agent` already provides the lower-level durable primitives:
SQLite, schedules, `keepAliveWhile()`, abort registries, and `runFiber()`.
Putting this API in `Agent` would either make the base class know about chat or
force users to rebuild Think-specific safety rules themselves.

## Key Design Decisions

### No durable generation

Earlier designs considered storing a submission generation to distinguish rows
created before and after `resetTurnState()`. The simpler invariant is better:
reset synchronously marks all pending submissions as `skipped`, and future
submissions are just normal `pending` rows. Running turns are protected by the
existing turn queue generation and conditional terminal updates.

### No `locked_at`

`started_at` already records when a row moved to `running`. A separate lock
timestamp added another field without changing the recovery decision. Recovery
is based on status, message application, and chat recovery evidence.

### No public `recovering`

Recovery is not a user action. Exposing it would make the public state machine
more complex without giving callers a clear new decision to make. A recovered
submission remains `running` until it becomes terminal.

### No `AbortSignal` on `submitMessages()`

`AbortSignal` is in-memory and does not cross RPC or hibernation boundaries
reliably. Durable cancellation is explicit through `cancelSubmission()`. Direct
turn helpers such as `saveMessages()` can still accept `AbortSignal` because
they are tied to the lifetime of the in-process call.

### Workflows remain separate

Durable submissions are a single Think turn. Workflows are durable processes.
Using workflows for this feature would force users to create workflow instances
just to say "please run this chat turn eventually", and it would duplicate
Think's existing turn queue, Session integration, and chat recovery machinery.
