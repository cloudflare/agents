# Think

An opinionated `Agent` base class for AI assistants. Think owns the chat lifecycle — the agentic loop, message persistence, streaming, client tools, resumable streams, durable recovery, and extensions — on Durable Object SQLite.

**Status:** experimental (`@cloudflare/think`).

This file records how Think is put together and why. For API usage see [`docs/think/index.md`](../docs/think/index.md) and the pages it links; for recovery behavior shared with `AIChatAgent` see [`docs/agents/chat-agents.md#stream-recovery`](../docs/agents/chat-agents.md#stream-recovery).

## Problem

Every chat agent needs the same infrastructure: durable message storage, streaming with cancellation, a tool loop with step limits, client-side tools and approvals, stream resumption after reconnect, and recovery when the Durable Object is evicted mid-turn. `Agent` provides the Durable Object primitives but no opinion on how to run a chat. `AIChatAgent` provides the protocol plumbing but leaves the model call to the subclass.

Think is the opinion: the subclass declares a model, tools, and context, and Think runs the turn.

## How it works

### Streaming and persistence

When a turn finishes, Think persists the assistant message and settles and deletes its resumable stream in one SQLite transaction (the cutover), so a crash leaves either the stream (recovery rebuilds the message from it) or the message, never both. The transcript broadcast (`cf_agent_chat_messages`) is sent before the terminal `done` frame, because clients switch to ready on `done` and a later snapshot would overwrite a message the user sent in between ([#2119](https://github.com/cloudflare/agents/issues/2119)).

### One conversation per instance

A Think instance holds one conversation on the default Sessions handle. Multi-chat products compose Durable Objects: a per-user directory owns the chat list and shared resources (workspace, MCP), and each conversation is its own Think instance. The former `examples/assistant` implemented this with facet children; [rfc-user-chat-durable-objects.md](./rfc-user-chat-durable-objects.md) records the accepted move to top-level chat Durable Objects. The user guide is [`docs/think/multi-chat.md`](../docs/think/multi-chat.md).

## Tools

### Fetch tools (`@cloudflare/think/tools/fetch`)

Key decisions: named tools so per-target policy is baked in; `GET` only, because mutations belong in approval-gated actions and recovery can replay a turn; SSRF defenses for the public path (private, loopback, link-local, and `*.internal` targets blocked, credentials rejected, IPv4 shorthand normalized); `maxBytes`, `maxModelChars`, and workspace spill as size knobs; allowlist-aware redirects with cross-origin header stripping; results returned as `{ ok, ... }` values rather than thrown.

## Actions on Tasks

`packages/think/src/action-ledger.ts` is a module with no storage of its own. It defines two Task definitions; every row is a run in `cf_agents_task_runs`.

**Effects (`__cf_think_action_effect`).** An action call with a ledger key runs as the run `__cf_effect:<key>`, with input `{ name, inputHash }` (`stableHash`, the 128-bit value hash Think always used: key order is ignored, a `Date` hashes by its time). Attempt 1 runs the call's `execute` from the run's `local`, at once (`start: "now"`), and the run's result is its recorded value.

- A later call with the same key, name and input replays the result without running. Another name or input under the key answers `ActionKeyConflict`, also while the first call still runs in this isolate; a same-input caller in this isolate shares the running call.
- A run a reset cut off comes back as attempt 2 with no `local`: it parks `in-doubt`, and runs nothing. A caller answers `ActionPendingError`, unless the key is an explicit `idempotencyKey` and the claim is older than `actionLedgerPendingRetryLeaseMs`: then the run is aborted, deleted and run again (`action:ledger:reclaimed`). A fallback `tool:<toolCallId>` key is never reclaimed.
- Retention (`actionLedgerRetention`) deletes completed runs and claims left in doubt per their windows, at most `maxSweepRows` per start. A claim this isolate is running is never swept.

**Decisions (`__cf_think_action_decision`).** A `durable-pause` action parks as the run `__cf_decision:<execution id>` (run ids are one space per agent, so each kind has its prefix; callers see the execution id), with the action, tool call and model input as input and the approval descriptor as metadata (`TaskSettlement.park("decision")`, no deadline). `pendingApprovals()` lists the parked runs. `approveExecution` / `rejectExecution` settle the run once with the verdict (`tasks.settle`); a second answer, or one after another verdict, gets "no longer pending".

- A codemode approval or rejection calls the codemode runtime once, from `approveExecution` / `rejectExecution`, and records the outcome as a decision run that completes at once. The runtime is never called again after a reset: `approve` resumes whatever is paused now, so a second call could approve a pause nobody approved.

**Released data.** On start, `cf_think_action_ledger` rows become effect runs (a settled row as a completed run that replays), `cf_think_action_pending_approvals` rows are parked again under their ids (their TTL counts from the move), and `cf_think_deferred_resolved_pauses` entries become completed decisions with `resolvedPause`. The old table and key are then dropped. The move is one way.

## Current distinctions from AIChatAgent

Think and `AIChatAgent` share Sessions, Streams, reconciliation, concurrency strategies, durable recovery, programmatic turns, and the client protocol and hook. The remaining differences are intentional:

- Think owns model selection, the tool loop, context assembly, and compaction. `AIChatAgent` exposes `onChatMessage() → Response` and leaves the model call to the subclass.
- Think treats regeneration as a new branch. `AIChatAgent` keeps destructive regeneration and `maxPersistedMessages`.
- `AIChatAgent` converts legacy message shapes (`autoTransformMessages`) and accepts client transcript sync. Think expects current UI messages and is server-authoritative.
- Think adds workspace tools, extensions, actions, channels, messengers, submissions, scheduled tasks, workflows, and `chat()` RPC.

See [think-vs-aichat.md](./think-vs-aichat.md).

## Key decisions

### A base class instead of a mixin

The message store, streaming protocol, persistence pipeline, recovery, and error handling are intertwined. A mixin would have to compose with others that also wrap `onMessage`, `onStart`, and storage. A base class makes the lifecycle explicit.

### Hooks instead of an `onChatMessage` override

Every entry path funnels through one pipeline, so a hook fires the same way for WebSocket, RPC, programmatic, messenger, and recovery turns. Replacing the whole loop would bypass tool merging, recovery, and persistence rules that the other paths depend on.

### Idempotent message IDs

Sessions treats an append of an existing ID as a no-op and exposes an explicit update. Retries and reconnects can repeat an append safely, while assistant updates stay deliberate.

### A live message projection

Think keeps an in-isolate message array for its model and client paths. The Sessions change feed patches it after durable writes; SQLite remains authoritative across eviction.

### The loopback pattern for extensions

Extension Workers loaded through `WorkerLoader` can only receive `Fetcher` / `ServiceStub` bindings, not `RpcStub`. `HostBridgeLoopback` carries serializable props and resolves the agent at call time. See [loopback.md](./loopback.md).

## Tradeoffs

**Think is opinionated.** It assumes AI SDK UI messages, `streamText`, and the `cf_agent_chat_*` protocol. Agents that need a different message format or loop should use `AIChatAgent` or `Agent` directly.

**Some host paths still materialize arrays.** Startup hydration is byte-budgeted, but reconciliation, client transcript snapshots, and model assembly still use arrays. [sessions.md](./sessions.md) records which paths could move to streamed reads.

**Reconciliation is host-owned.** Client-generated IDs and tool states are wire-protocol concerns, so Think reconciles before writing to Sessions rather than inside storage.

## Inspiration

Think's design — skills, extensions, tree-structured sessions, compaction, and context engineering — was inspired by [pi](https://pi.dev), a minimal terminal coding agent by Mario Zechner / Earendil Inc.

## History

- [think-roadmap.md](./think-roadmap.md) — the original five-phase implementation plan (historical)
- [rfc-think-multi-session.md](./rfc-think-multi-session.md) (rejected) and [rfc-user-chat-durable-objects.md](./rfc-user-chat-durable-objects.md) (accepted) — multi-chat topology
- [workspace.md](./workspace.md) — the deprecated Shell Workspace that Think used before `@cloudflare/computer`, kept for data migration
