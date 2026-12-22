> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Think Durable Submissions

Durable programmatic chat turns for `Think`, exposed through
`submitMessages()`.

**Status:** implemented.

Related:

- [think.md](./think.md) — overall Think architecture
- [sessions.md](./sessions.md) — Session-backed message storage
- [docs/think/programmatic-submissions.md](../docs/think/programmatic-submissions.md) — user-facing API guide
- [server-driven-messages.md](../docs/agents/server-driven-messages.md) — lighter-weight server message patterns
- [workflows.md](../docs/agents/workflows.md) — durable multi-step orchestration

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

## API Shape

The core API is:

```typescript
await this.submitMessages(messages, {
  submissionId,
  idempotencyKey,
  metadata
});
```

It returns a `SubmitMessagesResult` immediately after the submission has
been recorded and the initial status hook has run. `accepted: true` means a new
submission was created. `accepted: false` means the call matched an existing
submission by `submissionId` or `idempotencyKey`.

`messages` must contain at least one `UIMessage`. Empty submissions are rejected
before anything is recorded; the API is for injecting concrete work, not for
nudging the model with the current session unchanged.

The companion APIs are:

- `inspectSubmission(submissionId)`
- `listSubmissions(options)`
- `cancelSubmission(submissionId, reason?)`
- `deleteSubmission(submissionId)`
- `deleteSubmissions(options)`
- `onSubmissionStatus(submission)` for subclass observability

Statuses are intentionally simple:

| Status      | Meaning                                 |
| ----------- | --------------------------------------- |
| `pending`   | Accepted and waiting for its turn       |
| `running`   | Claimed by the agent and executing      |
| `completed` | The Think turn completed successfully   |
| `aborted`   | The submission was cancelled            |
| `skipped`   | Turn state was reset                    |
| `error`     | Execution failed or recovery was unsafe |

There is no public `recovering` status. Chat recovery is an implementation
detail; externally the submission remains `running` until recovery reaches a
terminal outcome.

Allowed transitions:

| From      | To                            | Trigger                                                |
| --------- | ----------------------------- | ------------------------------------------------------ |
| none      | `pending`                     | `submitMessages()` accepts new work                    |
| any       | unchanged                     | idempotent retry returns the existing submission       |
| `pending` | `running`                     | the session's lane reaches the submission              |
| `pending` | `aborted`                     | `cancelSubmission()` before execution                  |
| `pending` | `skipped`                     | `resetTurnState()` before execution                    |
| `running` | `completed`                   | Think turn completes successfully                      |
| `running` | `aborted`                     | durable cancellation aborts the active turn            |
| `running` | `skipped`                     | `resetTurnState()` while running                       |
| `running` | `error`                       | execution failed, replay is unsafe, or recovery failed |
| terminal  | terminal, no further mutation | late completion and recovery updates are ignored       |

## Durable State

A submission is a `ThinkHarness` operation: a Tasks run of the definition
`__cf_think_harness_submission` in the session's lane `think:<session>`. It
shares that lane with the session's other operations, so it runs in order with
chat turns. Tasks keeps the record: id, idempotency key, status, attempt,
timestamps, the messages as the run's input and the app's metadata. Progress and
output are kept in the run's metadata under `__cf_progress`.

The retired `cf_think_submissions` table is moved into runs once: each row is
deleted as it is moved. After the last, a root drops the table and a sub-agent
keeps it, empty.
`messagesAppliedAt` is no longer written. It is read only from rows a release
left. A `running` one whose turn's run or fiber is still there carries on with
that turn. With neither left, it is decided as that release did whether it can
run again: with any of its messages already in the Session, it cannot, and it
becomes `error`.

The run is the durable source of truth. In-memory state may accelerate the
current isolate, but the implementation must be able to reconstruct progress
from SQLite after hibernation.

## Execution Flow

1. `submitMessages()` submits the messages to the harness session with
   `submission: true`, which creates the run, emits `submission:create` and the
   initial `pending` status, and returns. It does not start model work inside the
   short acceptance invocation: the run starts from the alarm, which also gives
   tracing spans the correct lifecycle owner, so no `invoke_agent` span crosses
   an invocation boundary.
2. Tasks runs the operation when the session's lane reaches it.
3. The harness's operation handler runs the turn: the same chat turn as every
   other entry path, which stores the submitted messages and answers them.
4. The run ends `completed`, `aborted`, `skipped` or `error`. A terminal status
   is final, so late completions cannot overwrite cancellation or reset
   outcomes.

There is no separate drain or submission queue: Tasks' lane is the queue.

## Failure boundaries

A reset at any point neither loses accepted work nor adds its messages twice:

| Reset                         | What happens                                                 |
| ----------------------------- | ------------------------------------------------------------ |
| Before the run exists         | The caller got no `accepted: true` and may retry             |
| After the run exists          | The run survives and runs                                    |
| While the messages are placed | All of them are stored or none is                            |
| After they are placed         | Chat recovery continues the turn; the status stays `running` |

The messages and the record that they were placed (`think:placed` in the run's
checkpoint) are written in one transaction, and a later attempt that finds the
record does not place them again. Without that, a recovered submission could
repeat the user's messages in the conversation.

## Recovery Rules

There is no start-up reconciliation of submissions. An interrupted submission's
turn recovers through the harness's turn recovery like any other turn, and the
submission remains `running` until that is terminal.

One rule is specific to submissions: Think abandons the recovery when the
submission's turn has stored nothing for longer than the stale window, measured
from its last activity (or from its start when it stored nothing), and the
submission ends `error`. The default window is 15 minutes. The window prevents an
old, abandoned turn from running again long after its caller gave up on it.
Subclasses with legitimate longer-running turns can override
`protected static submissionRecoveryStaleMs` instead of disabling the safety net
entirely.

## Reset and Cancellation

`resetTurnState()` starts an abort of every turn in the session, submissions
included, and returns without waiting. Turns started afterwards wait for that
stop first. Submissions that were still `pending` end `skipped`, possibly
only after `resetTurnState()` has returned; there is no drain left that could
claim one in between.

`cancelSubmission()` aborts a `pending` or `running` submission's run, including
one in recovery, which is an attempt of the same run.

## Idempotency Semantics

`idempotencyKey` is a dedupe key, not a payload validator. If a retry uses the
same key with different messages, Think returns the existing submission and
does not replace its stored payload.

If both `submissionId` and `idempotencyKey` are provided, they must refer to the
same existing submission. If they point at different submissions, Think rejects the
call instead of guessing which identity wins.

This matches the expected external-job pattern: callers should derive the key
from their own durable event id and treat the first accepted payload as the
canonical one.

## Observability

Think emits lifecycle events for durable submissions:

- `submission:create` when a new submission is accepted
- `submission:status` whenever a status transition is emitted
- `submission:error` when a transition reaches `error`

Subclasses can also override `onSubmissionStatus(submission)`. The hook is
awaited via `keepAliveWhile()`, so acceptance and recovery paths do not drop the
status callback just because the Durable Object would otherwise go idle.

## Retention

Terminal rows are retained until the application deletes them. This is
deliberate: callers often need a durable status ledger after the original RPC
has returned.

Applications should periodically call `deleteSubmissions()` for terminal rows
they no longer need. Active rows are not deleted by the cleanup APIs.

## Why This Lives in Think

The durable submission API is chat-specific:

- It persists `UIMessage[]`.
- It appends to Think's Session store.
- It runs in the Think session's lane and inference loop.
- It coordinates with Think chat recovery and stream metadata.

The base `Agent` already provides the lower-level durable primitives:
SQLite, schedules, `keepAliveWhile()`, abort registries, and `runFiber()`.
Putting this API in `Agent` would either make the base class know about chat or
force users to rebuild Think-specific safety rules themselves.

## Key Design Decisions

### No durable generation

Earlier designs considered storing a submission generation to distinguish rows
created before and after `resetTurnState()`. It is not needed: a reset aborts the
runs that are open when it is called, later turns wait for that stop, and a
terminal status is final.

### No `locked_at`

The run already records when it started. A separate lock timestamp would add
another field without changing the recovery decision.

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
Think's existing lane, Session integration, and chat recovery machinery.

## Invariants to Preserve

- A submission's run exists before `submitMessages()` returns `accepted: true`.
- Submitted messages are appended to Session only when the submission is
  `running`.
- Reset does not wait for the stop; turns started afterwards do.
- Terminal statuses are final; late completion paths must not overwrite them.
- Idempotent retries must not append duplicate messages.
- A submission's messages and the record that they were placed are written in one
  transaction; recovery never places them again.
- Public inspection should expose the user contract, not internal recovery
  markers.
