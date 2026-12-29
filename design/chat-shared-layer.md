> **Unmaintained internal design note.** Nobody keeps this up to date. It may be wrong, and may describe things that never shipped or have since been removed. Don't use it to answer how the SDK behaves; use [the docs](https://developers.cloudflare.com/agents/) and the source.

# Chat Shared Layer

Shared streaming, persistence, and protocol primitives for the `cf_agent_chat_*` WebSocket protocol. Lives in `packages/agents/src/chat/` and is consumed by both `@cloudflare/ai-chat` and `@cloudflare/think` (the opinionated assistant base class).

## Problem

`@cloudflare/ai-chat` and `@cloudflare/think` both implement the same WebSocket chat protocol and share fundamental streaming/persistence concerns, but they live in separate packages with no shared code path. Think was forced to **fork** `message-builder.ts` (with a drift warning comment) and reimplement sanitization because `agents` — the only package both depend on — didn't have these primitives.

This led to:

- **Duplicated chunk-to-message logic** (`applyChunkToParts`) across two packages, with a comment warning about drift risk
- **Duplicated sanitization** (OpenAI metadata stripping, row-size enforcement) with subtle behavioral differences
- **Duplicated wire protocol constants** (`MSG_CHAT_*` strings matching `MessageType` values)
- **Duplicated metadata handling** (the `start`/`finish`/`message-metadata` switch that `applyChunkToParts` doesn't cover) in three separate code paths: ai-chat server, ai-chat client, and Think server

On the ai-chat side, `index.ts` and `react.tsx` already mixed too many concerns together — streaming, reconciliation, persistence, broadcasting, turn management — making the code difficult to modify and reason about. The server kept growing (to ~7.9k lines, with durable chat-recovery layered on) until the shared chat functions and turn definition took much of it, leaving `index.ts` at about 1,850 lines; the React hook has since moved into `agents/chat/react` so both packages share it.

## Architecture

```
packages/agents/src/chat/          ← shared foundation
  index.ts                         barrel exports

  # the turn
  chat-host.ts                     the ChatHost contract and chatTurnDefinition, the body of every turn
  chat-functions.ts                what a host's methods and socket handler call: submit, cancel, clear,
                                   answer a tool, resume, dispatch a protocol frame
  agent-tool-turns.ts              an agent-tool run as the child's chat turn
  before-turn.ts                   what a turn settles in the transcript before the model is called
  repair-transcript.ts             settle interrupted tool calls, strip trailing reasoning
  continue-checkpoint.ts           the request a continuation sends the model
  request-context.ts               the key the stored client tools and body live under
  turn-stop.ts                     how a turn's own signal decides that it was stopped
  lifecycle.ts                     shared lifecycle / result / config types (MessageConcurrency, ...)

  # replies and messages
  reply-source.ts                  ReplySource / responseSource: an onChatMessage Response as chunks
  message-builder.ts               applyChunkToParts, getPartialStreamText + types
  stream-accumulator.ts            StreamAccumulator class
  joined-deltas.ts                 join a part's deltas before the AI SDK reads them
  reply-empty.ts                   whether a reply holds nothing
  stored-replies.ts                a request never shortens a stored reply
  tab-tool-calls.ts                a tab's messages hold only tool calls the server's model made
  merge-user-messages.ts           the message the `merge` strategy stores
  message-reconciler.ts            reconcileMessages, reconcileOrphanPartial, assistantContentKey
  tool-state.ts                    tool-part update / interaction helpers
  tool-output-truncation.ts        truncation of older tool output
  provider-tool-payloads.ts        truncate provider-executed tool payloads
  truncate-older-messages.ts       truncateOlderMessages / truncateOlderToolResults for model requests
  client-tools.ts                  ClientToolSchema, createToolsFromClientSchemas
  text-segment-joiner.ts           join a structured stream's text segments

  # frames and resume
  protocol.ts                      CHAT_MESSAGE_TYPES constants (chat + resume + tool + recovery)
  wire-types.ts                    MessageType enum, wire message types, ChatTurnOutcome
  parse-protocol.ts                parseProtocolMessage
  chat-frames.ts                   ChatFrames / frameText: sending frames to tabs
  connection.ts                    sendIfOpen WS send guard
  origin-message-ids.ts            originating user message ids on outgoing frames
  recent-terminals.ts              the terminal frames of the last few requests
  stream-rows.ts                   read chat's rows from the Streams capability, replay settled streams
  replay-frames.ts                 wire framing for replayed chunks
  replay-batch.ts                  batch replayed chunks on the client
  replay-dedupe.ts                 replay de-duplication for continuation streams
  agent-tools.ts                   agent-tool-as-child event state

  # recovery
  recovery-incident.ts             incident budget math + storage helpers
  recovery-backoff.ts              the wait before a retry, Retry-After
  recovery-codec.ts                ChatRecoveryCodec (AISDKRecoveryCodec)
  provider-errors.ts               what a provider's error means for a turn
  stall-watchdog.ts                iterateWithStallWatchdog

  # client
  react.tsx                        useAgentChat and tool part helpers (exported as agents/chat/react)
  ws-chat-transport.ts             WebSocketChatTransport (re-exported by transport.ts as agents/chat/transport)
  broadcast-state.ts               broadcastTransition state machine
  queued-messages.ts               where a tab keeps and draws waiting messages
  chat-throttle.ts                 how often chat state may re-render

  # for what earlier releases left in storage
  turn-task.ts                     the released chat-turn Task definition
  recovery-task.ts                 the released recovery Task definition
  interrupted-turn.ts              planInterruptedTurn
  recovery.ts                      chat-fiber snapshot codec
  reply-stream.ts                  ReplyStreams over a release's stream rows
  orphan-persist.ts                rebuild a message from a cut-off stream's chunks
  orphan-store.ts                  OrphanPersistStore interface
  legacy-chat-streams.ts           a release's stream tables
  release-progress.ts              remove a release's recovery progress counter

packages/ai-chat/src/              ← stable chat agent
  index.ts                         AIChatAgent (uses shared imports)
  turn-host.ts                     AIChatAgent's ChatHost
  released-rows.ts                 carry an earlier release's rows onto current turns
  react.tsx                        re-exports agents/chat/react
  ws-chat-transport.ts             re-exports agents/chat/transport
  types.ts                         re-exports MessageType and wire types from agents/chat

packages/think/src/                ← opinionated assistant
  think.ts                         Think (runs on ThinkHarness, agents/harness/think)
  react.tsx                        useAgentChat wrapper over agents/chat/react
  extensions/                      ExtensionManager, HostBridgeLoopback (standalone)
```

**Dependency direction**: `ai-chat → agents`, `think → agents`. The shared layer resolves the circular dependency that caused the original fork.

## Modules

### message-builder.ts

**`applyChunkToParts(parts, chunk) → boolean`** — the core chunk-to-message-part builder. Mutates a `UIMessage["parts"]` array in place for streaming performance. Returns `true` if the chunk type was recognized, `false` for types the caller must handle (`start`, `finish`, `message-metadata`, `error`, `finish-step`).

This is the single most shared piece of code in the chat system. Used by:

- `StreamAccumulator.applyChunk` — the higher-level wrapper, used by the client's broadcast state, `orphan-persist.ts` (rebuilding a stream an earlier release left), `ThinkHarness`'s `accumulate()`, and channels. Live server replies are built with the AI SDK's `readUIMessageStream` instead.

**Key type: `StreamChunkData`** — deliberately loose (index signature, many optionals) to match the wire format without encoding chunk-type-specific constraints. The `messageMetadata` field is typed as `unknown` (not `Record<string, unknown>`) to match `UIMessageChunk` from the AI SDK.

### Sanitizing and row size

Message persistence in both hosts goes through `agents/sessions`, which sanitizes messages and offloads oversized payloads losslessly (content-addressed attachments, chunked rows) instead of truncating.

**`sanitizeMessage(message) → UIMessage`** — re-exported by `agents/chat` from `agents/sessions/sanitize`. Strips OpenAI ephemeral fields (`itemId`, `reasoningEncryptedContent`) from `providerMetadata` and `callProviderMetadata`, then filters truly empty reasoning parts.

Neither host cuts a message to fit a row: Sessions splits a large message across rows and reads it back whole. `AIChatAgent`'s `_sanitizeMessageForPersistence` truncates the large strings in server-executed (Anthropic-style) tool payloads with `truncateProviderToolPayloads` (`provider-tool-payloads.ts`), since the model has already read them, and then runs the protected `sanitizeMessageForPersistence()` hook. The row-size enforcement that used to live in `chat/sanitize.ts` has been removed.

### stream-accumulator.ts

**`StreamAccumulator`** — wraps `applyChunkToParts` and handles the chunk types it returns `false` for. Manages `messageId`, `parts`, and `metadata` as a coherent unit.

```typescript
class StreamAccumulator {
  messageId: string;
  readonly parts: UIMessage["parts"];
  metadata?: Record<string, unknown>;

  applyChunk(chunk: StreamChunkData): ChunkResult;
  toMessage(): UIMessage;
  mergeInto(messages: UIMessage[]): UIMessage[];
}
```

**`ChunkResult`** carries an optional **`ChunkAction`** — a discriminated union that signals domain-specific concerns without the accumulator knowing about them:

| Action type                 | When                                                                                  | Caller handles                            |
| --------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- |
| `start`                     | `start` chunk with optional `messageId` / `messageMetadata`                           | Metadata already merged by accumulator    |
| `finish`                    | `finish` chunk with optional `finishReason`                                           | Metadata already merged by accumulator    |
| `message-metadata`          | `message-metadata` chunk                                                              | Metadata already merged by accumulator    |
| `tool-approval-request`     | `tool-approval-request` chunk                                                         | Nothing: the reply is stored when it ends |
| `cross-message-tool-update` | `tool-output-available` / `tool-output-error` for a `toolCallId` not in current parts | Nothing reads this action                 |
| `error`                     | `error` chunk                                                                         | Nothing reads this action                 |

**`mergeInto(messages)`** — produces a new message array by finding an existing message (by `messageId`, or walking backward for last assistant in continuation mode), then replacing or appending. This replaced the `flushActiveStreamToMessages` function on the client and the `activeStreamRef` + metadata merge pattern.

**Where the accumulator is used vs. not:**

- **Client** (`agents/chat/react.tsx`, shared by both packages' React exports): Uses `StreamAccumulator` for broadcast/resume streams. The transport-owned path (local tab requests) still goes through `useChat`'s built-in pipeline.
- **Both servers**: a live reply is built with the AI SDK's `readUIMessageStream` ([the turn](#chat-hostts-and-chat-functionsts)). `StreamAccumulator` rebuilds a message from stored chunks only: `orphan-persist.ts` and `ThinkHarness`'s `accumulate()`.

### chat-host.ts and chat-functions.ts

Every chat turn is a run of one shared definition, `chatTurnDefinition` (`chat-host.ts`), on the chat's lane, so the lane orders turns. `AIChatAgent` registers it as `__cf_ai_chat_turn`, and `ThinkHarness` calls it from its operation handler.

A host supplies a `ChatHost`: the model call (`respond`) and optional hooks. The module owns the turn's run, its stream and its stored reply. The host's public methods and socket handler call the functions in `chat-functions.ts`:

- `chatDispatch` handles a socket frame that starts, stops, clears or answers a turn.
- `submitTurn` starts a turn, with the request's messages and an arrival policy (`queue`, `latest`, `merge`, `drop`, debounce).
- `cancelTurn` and `stopAllTurns` stop one turn or all of them.
- `answerTool` stores a tool result or approval and starts the continuation.
- `resumeChat` and `replayTurn` answer a reconnecting tab.

This replaced a set of separately owned parts (`ChatTurns` and its queue, abort registry, concurrency and continuation controllers; `ChatAdmissions`; `runServerTurn`; the continuation runner; `AgentToolRuns`; and the reply pump). Tasks now keeps what they kept: a request that was accepted survives a reset as its run's input and metadata, and a server-started turn is the same kind of run as a client's.

### reply-source.ts and the reply's stream

**`ReplySource`** is a model's reply as UI message chunks. `responseSource(response, body, requestId)` reads an `onChatMessage` `Response`: SSE lines (a line may span two reads) or plain text as one text part.

The turn writes a reply's chunks into the Streams capability's chunk log, one stream per turn, in batches (every 10 chunks or 512 KB, early when the model pauses, at most once per 250 ms). Some chunks are written at once: a tool call's input, approval request and outcome, so a reset while a tool runs finds the call stored (or the tool would run again); the end of a step; and the first delta of each text or reasoning part. `ReplyStreams` (`reply-stream.ts`) is the earlier writer over the same log; it now reads and settles only the streams an earlier release left.

### before-turn.ts and repair-transcript.ts

A provider rejects a request that holds a tool call with no result, and Anthropic rejects an assistant message that ends in a thinking block. These two files keep both out of a request.

- `repairTranscriptBeforeTurn` settles every unanswered call in a message a later message follows, whoever owns it, and an approved call that never ran. A turn that starts a new reply treats the last message the same way, except that it keeps a call whose approval the user has answered, which the AI SDK runs or denies in this turn. A continuation turn keeps, in the message it continues, a call to a tool the client sent a schema for and an approval request, and reports them as `keptToolCallIds`. A turn that kept any does not call the model.
- `settleInterruptedReply` settles a reply whose stream was cut off, before it is stored. A call a client is known to own is kept. The turn's own recovery does this with `repairCutOffTools` (`chat-host.ts`).
- `stripTrailingReasoning` removes the reasoning an assistant message ends in. It runs when an interrupted turn's partial reply is stored. The before-turn repair keeps a stored reply's trailing reasoning and leaves it out of the model request only.
- `settleInterruptedPart` (`message-builder.ts`) closes a text or reasoning part an interruption left streaming. Both hosts apply it to the message a continuation extends, so the continuation's parts follow the cut-off ones in order.
- `replyIsEmpty` (`reply-empty.ts`) says whether a reply holds nothing a client can show and nothing a model request can carry. Such a reply is not stored.
- `chunkMustBeStoredNow` (`recovery-codec.ts`) is the same kind of rule for `ReplyStreams`, which now serves only streams an earlier release left; the current turn's is in `chat-host.ts` (above).
- `interruptedToolPartAsError` is the default for the hosts' `repairInterruptedToolPart` hook. Its text says what is known about the call.
- A repair that changed something is reported as `chat:transcript:repaired`.

### request-context.ts

The stored client tools and body that later turns run with live in the session's config under `transcript:chat:request`, so a chat clear drops them. `request-context.ts` holds the key and two helpers. A client turn stores what it sent when it starts (a host turn fills what it lacks from the stored value). A tool answer that lists client tools replaces only the stored tools. Both write without comparing with the stored value, and a value over the row budget is not kept.

### agent-tool-turns.ts

An agent-tool run is the child's chat turn: one Task run under `agent-tool:<runId>`, with `startAgentToolTurn`, `recordAgentToolProgress`, `inspectAgentToolTurn` and `reclaimAgentToolStreams`. It keeps no table; `cf_ai_chat_agent_tool_runs` is only read for rows a release left.

### protocol.ts

**`CHAT_MESSAGE_TYPES`** — plain string constants for the wire protocol message types, including `STREAM_PENDING` (`cf_agent_stream_pending`) and `CHAT_RECOVERING` (`cf_agent_chat_recovering`). Think uses these directly. The `MessageType` enum with the same values lives next to them in `wire-types.ts`; `@cloudflare/ai-chat/types` re-exports it.

### message-reconciler.ts

Pure functions for aligning client messages with server state during persistence. Both `@cloudflare/ai-chat` and `@cloudflare/think` consume `reconcileMessages` (`Think` through `ThinkHarness`): a client can post an optimistically-minted assistant snapshot (e.g. while a prior tool call is still streaming), so reconciling it against the server's current path maps client IDs onto server IDs and lets stale client tool states pick up the server's outputs — without it, an INSERT-OR-IGNORE-by-ID persist would write a duplicate orphan assistant row.

**`reconcileMessages(incoming, serverMessages, sanitize?)`** — three steps:

1. **ID reconciliation**: exact ID matches first. Then, for an assistant message with tool calls, a stored message with the same calls (same `toolCallId`, tool and input); for one without, a stored message with the same content (JSON of the sanitized parts). Each stored message is claimed once.

2. **Tool output merge**: a call the client still shows as `input-available`, `approval-requested` or `approval-responded` takes the settled state (`output-available`, `output-error` or `output-denied`) from the stored message its own message matched, and from no other.

3. **Stale copies**: a copy the client also sent under its stored ID is dropped.

The module also exports **`reconcileOrphanPartial(existing, incoming)`** — the orphan-persist **(c)** merge primitive (shared; ai-chat is the only consumer today). It is described with the rest of the orphan path in [Recovery](#recovery). A per-message `resolveToolMergeId` once matched tool calls again at persist time; that matching is now the first step above.

### Recovery

Recovery is shared by both hosts because it is part of the turn definition. It was first shared as a `ChatRecoveryEngine` with host-supplied adapter and wake-hook seams, because the two hosts' copies of this state machine were drifting (better fixes landing in one but not the other). That engine, its adapter interfaces and its attempt and route files have been removed.

A turn interrupted by a Durable Object reset (hibernation, process death, or deploy churn), on a root agent or a routed facet, is run again by Tasks. A live stall or transient provider error ends the attempt with a retry: a stall at once, a provider error after a backoff (`recovery-backoff.ts` reads `Retry-After` from the error). The next attempt continues from what was stored. Hosts have their say through `onChatRecovery` and `onExhausted`.

Durable chat recovery is an invariant in both hosts: every chat turn is a Task run. `ChatRecoveryConfig` accepts `true` or a tuning object, not `false`; previously compiled JavaScript that still supplies `false` is resolved to the default configuration. This guarantees that agent-tool child inspection can use durable recovery state after a restart instead of relying on instance-local abort controllers or stream managers.

**Ordering invariants** of a recovering attempt: rebuild what was streamed from the stored chunks and store that partial at once, on every recovery, so non-idempotent tool results aren't discarded (#1631) → evaluate the budget with the pure `evaluateChatRecoveryIncident` (the incident is kept in the run's checkpoint) → if the budget isn't spent, ask `onChatRecovery`; a hook that throws gives the turn up with `recovery_error` → drop the partial only when the hook said `persist: false` and the run settled no tool work → if the budget is spent or the hook said `continue: false`, end the turn as an error, and otherwise, in the same attempt, continue the stored partial or answer the question again.

**Orphan-persist seams** (`persistOrphanedStream`'s internals). This path runs only for a stream an earlier release left (AI Chat's `released-rows.ts` and `Think`'s released-stream path); a current turn's partial is stored by its recovery in `chat-host.ts`. `ReplyStreams.persistOrphan` runs the whole path for both hosts, in four steps:

| Step                    | Where                    | What                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) chunks → parts      | core                     | rebuild via `StreamAccumulator`; a reply that extended a stored message is replayed onto a copy of its parts from when the stream started                                                                                                                                                                                                                                                                   |
| (b) target id           | core                     | the message id recorded on the stream; an old stream with none takes the host's `legacyMessageId`                                                                                                                                                                                                                                                                                                           |
| (c) merge onto existing | core, host `mergeLegacy` | the rebuilt reply replaces the stored message but keeps a stored tool part that got as far; a stream that holds only part of the message (no recorded id, a continuation from before the base part count, or a rebuild that does not start with what the stored message holds, as a stream imported from `AIChatAgent` 0.8.4 does) takes the host's `mergeLegacy` (`AIChatAgent`: `reconcileOrphanPartial`) |
| (d) upsert by id        | host store               | an `OrphanPersistStore` write; `appendMessage` gets the stream's parent id                                                                                                                                                                                                                                                                                                                                  |

In (c) a stored tool part wins over the rebuilt one when it has got at least as far (a result beats an approval, an approval beats a call): a stream has no producer once it is orphaned, so a tool result or an approval that arrived since was written to the stored message, never to the stream. A result the stream itself carries for a call the message held before (a continuation's) is further on, and the rebuilt part stays.

A recovery attempt is the next attempt of the turn's own run, at a root and in a facet alike: a facet's runs execute under its own alarm pass, driven by its root ([alarm-coordination.md](./alarm-coordination.md)). Tasks registers a long attempt as tracked alarm work, so a long turn never blocks the Lifecycle job loop. The incident record remains the recovery state machine.

An attempt that recovers a turn records itself on the incident as an
`attemptsInFlight` entry. An isolate killed by a memory-limit reset cannot write anything,
so the next attempt counts entries left by another isolate in
`interruptedAttempts`, and `maxInterruptedAttempts` seals the turn. Nothing is
counted on the failure path. See
[rfc-chat-recovery-interrupted-attempts.md](./rfc-chat-recovery-interrupted-attempts.md).

A facet's turns and recovery attempts run on Tasks too: the run and its step
journal live on the facet, and Tasks mirrors its wake to the root's alarm.
The `_chatRecoveryContinue` / `_chatRecoveryRetry` callbacks survive only for
schedules an earlier version queued: AI Chat carries them onto the chat's lane,
and Think releases the held reply as interrupted (marked TEMPORARY). Legacy
chat fiber rows go through each host's `_handleInternalFiberRecovery`.

Full design + point-in-time decision record: [rfc-chat-recovery-foundation.md](./rfc-chat-recovery-foundation.md).

## Key decisions

### Why `agents/chat` and not a new package

Both `ai-chat` and `think` already depend on `agents`. Adding a new package would create another dependency edge and another build/publish step. The `agents` package already has subdirectory exports (`agents/mcp`, `agents/react`, etc.), so `agents/chat` follows the established pattern.

### Why the accumulator signals actions instead of handling them

The accumulator doesn't know about SQLite, WebSockets, or broadcasting. It signals via `ChunkAction` and leaves what to do to the caller, which keeps it testable as a pure data structure. No caller reads the returned action today: a server stores a tool result through `answerTool`, not through the accumulator.

### Why reconciliation is shared

Both hosts face client/server ID mismatch, so the pure reconciler functions live in `agents/chat` and both consume them:

- **`AIChatAgent`** must accept whatever IDs the AI SDK generates on the client side, and the `useChat` hook's internal state management can produce ID mismatches during streaming, tool interactions, and page refreshes.
- **`Think`** persists through Session (`INSERT OR IGNORE`-by-ID for user messages, upsert for assistant), which is idempotent by ID — but a client can still post an optimistically-minted assistant snapshot mid-turn. Reconciling it against the server's active path maps the client ID onto the server's and prevents a duplicate orphan assistant row.

### Why `StreamChunkData.messageMetadata` is `unknown`

The AI SDK's `UIMessageChunk` types `messageMetadata` as `unknown`. If `StreamChunkData` used `Record<string, unknown>`, passing a `UIMessageChunk` directly to `applyChunkToParts` would fail type checking. The accumulator uses an `asMetadata()` helper to safely narrow `unknown` to `Record<string, unknown>` at runtime.

## Tradeoffs

**The accumulator creates a new message on every `toMessage()` / `mergeInto()` call.** This is intentional for immutability (React needs new references for re-renders). It once stopped the server using `toMessage()` for a shared `_streamingMessage` reference without breaking identity; there is no such reference now, since live replies are built with `readUIMessageStream`.

**Wire protocol values exist as both `CHAT_MESSAGE_TYPES` and `MessageType`.** Both now live in `agents/chat` (`protocol.ts` and `wire-types.ts`), and `ai-chat` re-exports `MessageType`, so there is one package to keep in sync, but still two declarations of the same strings.

## What's next

### Turn serialization (done)

A chat's turns are Task runs on the chat's lane, which runs them one at a time, in order. A clear or a stop cancels the lane's runs. The concurrency policies (drop/latest/merge/debounce) are arrival policies of `submitTurn`.

This was first done by a `TurnQueue` class (`turn-queue.ts`), a serial async queue with generation-based invalidation that replaced `AIChatAgent`'s epoch and `Think`'s `_clearGeneration` and stopped concurrent `Think` calls interleaving on `this.messages`. The lane replaced it.

---

### Building live replies (done)

`AIChatAgent`'s live loop no longer mutates a shared `_streamingMessage`. Both hosts build a live reply with the AI SDK's `readUIMessageStream`, and a tool answer goes through `answerTool`: for a stored reply it updates the message with `applyToolUpdate`; a result for the streaming reply is added to its stream as a chunk and written at once; an approval for it is stored and applied after the reply is stored.

---

### Broadcast stream state machine (done)

`broadcastTransition` — a pure state machine for the accumulator-based broadcast/resume path — now lives in `agents/chat/broadcast-state.ts`. It manages the `StreamAccumulator` lifecycle that `useAgentChat`'s `onAgentMessage` handler previously tracked through scattered refs (`accumulatorRef`, `activeStreamIdRef`).

```typescript
type BroadcastStreamState =
  | { status: "idle" }
  | { status: "observing"; streamId: string; accumulator: StreamAccumulator };

type BroadcastStreamEvent =
  | {
      type: "response";
      streamId: string;
      messageId: string;
      chunkData?: unknown;
      done?: boolean;
      error?: boolean;
      replay?: boolean;
      replayComplete?: boolean;
      continuation?: boolean;
      currentMessages?: UIMessage[];
    }
  | { type: "resume-fallback"; streamId: string; messageId: string }
  | { type: "clear" };

function transition(
  state: BroadcastStreamState,
  event: BroadcastStreamEvent
): TransitionResult;
```

The machine handles accumulator creation (including continuation context walking), chunk application, replay suppression, done/error cleanup, and produces `messagesUpdate` closures for the caller to apply. Side effects (sending ACKs, calling `onData`, `setIsServerStreaming`) stay in the caller.

**Scope**: covers only the broadcast/resume accumulator path (path B). The transport-owned path (path A — local tab requests via `WebSocketChatTransport`) is managed by the AI SDK's `useChat` and doesn't go through the state machine. The transport's resume resolver state (`_resumeResolver`, `_resumeNoneResolver`, `_expectToolContinuation`) stays in `ws-chat-transport.ts`.

**What still uses independent variables**: `localRequestIdsRef` (path A vs B switch), `resumingToolContinuationRef` (tool continuation re-entrancy guard), `useChatHelpers.status` (AI SDK lifecycle), and the transport's resolver state. These cross-cut the broadcast/transport boundary and aren't part of the accumulator lifecycle.

**Server frame order**: a `done: true` or `error: true` frame ends the client's stream, and a later `cf_agent_chat_messages` snapshot replaces the client's message list. So when a turn persists an assistant message, the server sends that transcript broadcast before the turn's terminal frames, with the exceptions below. Otherwise a message the user sends right after the turn ends is lost from the UI until the next turn. The chat turn (`chat-host.ts`) stores a finished reply before it sends the end frame, for both hosts, and sends an error frame instead when the store fails. The transcript goes before the end frame, except for a stop, a recovered reply and a turn that changed the transcript at its end, where it goes after.

## History

- This design doc was created alongside the initial shared layer extraction.
- No prior RFCs — the extraction was motivated by Think's fork of `message-builder.ts` and the growing complexity of `ai-chat/src/index.ts`.
- TurnQueue extracted to `agents/chat/turn-queue.ts`. AIChatAgent and Think both adopt it, unifying turn serialization and the epoch/clear-generation concept.
- Broadcast stream state machine extracted to `agents/chat/broadcast-state.ts`. `useAgentChat`'s `onAgentMessage` handler uses `broadcastTransition` instead of manual accumulator/ref management.
- Think stripped to minimal core (since superseded by the Sessions replatform below): single-session inline storage, removed multi-session API, deleted `AgentChatTransport`, disconnected extensions from Think class. Session module and transport deleted.
- ResumableStream moved from ai-chat to `agents/chat/resumable-stream.ts`. Resume protocol constants (`STREAM_RESUMING`, `STREAM_RESUME_ACK`, `STREAM_RESUME_REQUEST`, `STREAM_RESUME_NONE`) added to `CHAT_MESSAGE_TYPES`. Think wired with full resume support.
- Client tool primitives (`ClientToolSchema`, `createToolsFromClientSchemas`) moved to `agents/chat/client-tools.ts`. Tool protocol constants (`TOOL_RESULT`, `TOOL_APPROVAL`, `MESSAGE_UPDATED`) added. Think implements client-side tools with debounce-based auto-continuation.
- Think now has: MCP `waitForMcpConnections`, message push on connect, feature parity with AIChatAgent's core chat experience.
- Durable chat-recovery orchestration unified in `agents/chat/recovery-engine.ts` (`ChatRecoveryEngine` over a `ChatRecoveryAdapter` + per-wake `ChatFiberWakeHooks`); `AIChatAgent`, `Think`, and the `experimental/pi-recovery` fixture all drive it. The orphan-persist path was factored into named seams: (a) shared `StreamAccumulator` reconstruction, (b) host `resolveOrphanTargetId`, (c) shared `reconcileOrphanPartial`, and (d) `OrphanPersistStore` upsert backed by Sessions. See [rfc-chat-recovery-foundation.md](./rfc-chat-recovery-foundation.md).
- Auto-continuation barrier (#1649 / #1650) extracted to `agents/chat/auto-continuation-controller.ts` (`AutoContinuationController`). The controller owns the coalesce timer, the `_barrierActive` double-fire guard, and the schedule/coalesce/fire lifecycle (`schedule` / `rearmForBatch` / `armTimer` / `fireWhenStable` / `activateDeferredAndReschedule` / `reset`), parameterized by an `AutoContinuationHost` (stream-active signal, pending-interaction signal, incomplete-batch test, apply-drain, `keepAliveWhile`, and the host `fire()` turn pipeline). Both hosts retain thin delegating wrappers over their original method names; `COALESCE_MS` (50ms) is now single-sourced on the controller. Exported `@internal` for sibling packages. Fast-follow: Think's `waitUntilStable()` now consults `controller.isArmed()` to wait out an armed continuation, converging its idle definition with ai-chat's `waitForIdle()`. See [rfc-chat-recovery-foundation.md](./rfc-chat-recovery-foundation.md).
- Adapter-spine helpers de-duplicated (Tier A + B, pure leaf lifts, no behavior change). Three byte-identical fragments shared by both hosts now live once in `agents/chat`: (1) `async-helpers.ts` — the `TIMED_OUT` sentinel, `awaitWithDeadline` (deadline-bounded race), and `drainInteractionApplies` (the substrate-free interaction-apply completeness drain, parameterized by `hasPending` / `getTail`); (2) `classifyAgentToolChildRecovery(storage)` in `recovery-incident.ts` — the parent's agent-tool reattach incident scan (in-progress > failed > none precedence); (3) `interceptAgentToolBroadcast(msg, hooks)` in `agent-tools.ts` — the #1575 outgoing-frame snoop that tails an agent-tool child's progress, parameterized by an `AgentToolBroadcastHooks` substrate (forwarders / liveSequences / lastErrors maps, the host response-type constant, and the host run-lookup). Both hosts delegate through their existing private method names and `broadcast()` overrides (which keep a cheap size-guard so the common no-child path stays allocation-free, then call `super.broadcast`), so all call sites are untouched. The recovery-engine adapter seam (`_chatRecoveryEngine` / `_runChatRecoveryFiber`) and the genuinely product-substrate `dispatch`/`classify`/`terminalize` methods were deliberately left in the hosts (RFC bucket 3) for the Turns effort. See [rfc-chat-recovery-foundation.md](./rfc-chat-recovery-foundation.md).
- `useAgentChat` and `WebSocketChatTransport` hoisted into `agents/chat/react` and `agents/chat/transport` (#1801). `@cloudflare/ai-chat/react` re-exports the hook; `@cloudflare/think/react` wraps it.
- Recovery continuations moved onto Tasks as chained `__cf_internal_chat_recovery` runs (#2194), and from there into chat-turn runs; that definition now only finishes runs an earlier version enqueued.
- Sessions moved into a Lifecycle capability (`agents/sessions`, #2196). Both hosts persist through it, so row-size truncation left the message path. `enforceRowSizeLimit` guarded only non-session tables until it was removed.
- `ResumableStream` rebuilt over the Streams Lifecycle capability (`agents/streams`, #2173).
- `ChatTurns` (`agents/chat/chat-turns.ts`) took over the turn coordination both hosts duplicated: the fields around `TurnQueue`, clear, cancel, the tool-result continuation decision, and the idle and stable waits.
- The rest of the turn loop's coordination moved into `agents/chat`: server-started turns (`server-turn.ts`), the auto-continuation turn (`continuation-turn.ts`), the recovery attempt and the live-interruption route (`recovery-attempt.ts`, `recovery-route.ts`), the turn fiber and the failure report (`turn-fiber.ts`, `turn-failure.ts`), agent-tool child runs (`agent-tool-runs.ts`), the before-turn repair (`before-turn.ts`) and the stored request context (`request-context.ts`).
- `ChatTurns`, the reply pump, `TurnQueue`, the recovery engine and the files around them were later replaced by one chat-turn definition (`chat-host.ts`) and the chat functions. The entries above name code as it was at the time.
