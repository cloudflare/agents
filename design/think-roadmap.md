# Think Roadmap

The implementation plan for `@cloudflare/think` — an opinionated chat agent base class built on Session for conversation storage and the Agents SDK for execution.

> This roadmap is retained as a historical implementation record. All phases are complete, and current recovery behavior is documented in [`docs/think/index.md`](../docs/think/index.md) and [`docs/agents/chat-agents.md#stream-recovery`](../docs/agents/chat-agents.md#stream-recovery).

This document synthesizes four prior analyses:

- [sessions.md](./sessions.md) — Session integration design (the foundation)
- [think-vs-aichat.md](./think-vs-aichat.md) — feature gap analysis vs AIChatAgent (raw material — superseded by this doc for prioritization)
- [chat-api.md](./chat-api.md) — API analysis of AIChatAgent + useAgentChat (informs what to avoid)
- [chat-improvements.md](./chat-improvements.md) — non-breaking improvements + shared code extraction (feeds into Phase 1)

Think has shipped as an experimental package. Treat the sections below as design history rather than current API reference.

---

## Status

| Phase | Description                                                | Status   | Commit     |
| ----- | ---------------------------------------------------------- | -------- | ---------- |
| **0** | Shared extraction (`agents/chat`) + non-breaking additions | **Done** | `56558cd1` |
| **1** | Session integration into Think                             | **Done** | —          |
| **2** | Regeneration (`regenerate-message` trigger)                | **Done** | —          |
| **3** | Programmatic API (`saveMessages`, `continueLastTurn`)      | **Done** | —          |
| **4** | Durability (`chatRecovery`, `onChatRecovery`)              | **Done** | —          |
| **5** | Polish (`messageConcurrency`, `resetTurnState`)            | **Done** | —          |

## Table of Contents

3. [What Think Has That AIChatAgent Doesn't](#what-think-has-that-aichatagent-doesnt)
4. [Remaining Gaps](#remaining-gaps)
5. [Deliberately Skipped](#deliberately-skipped)
6. [Client-Side Improvements](#client-side-improvements)
7. [Open Questions](#open-questions)

---

## What Think Has That AIChatAgent Doesn't

These are genuine advantages — features Think provides that AIChatAgent does not:

| Feature                                              | Think                                                                                                                                                                                                                                                             | AIChatAgent                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Context blocks**                                   | `configureContext()` blocks with auto-wired SQLite providers. Model can read/write its own persistent memory via `set_context` tool. Supports readonly blocks, writable blocks, and FTS5 searchable blocks (`search_context`).                                    | Not available. System prompt is static per-request. No LLM-writable persistent memory.                                                                                                                                                 |
| **Compaction**                                       | `onCompaction(fn)` + `compactAfter(threshold)`. Non-destructive overlays — original messages preserved, LLM-generated summaries replace ranges at read time. Iterative updates on subsequent compactions. Token-budget tail protection with tool-group alignment. | Not available. `maxPersistedMessages` deletes old messages (lossy).                                                                                                                                                                    |
| **Branching / regeneration**                         | Tree-structured messages via `parent_id`. Regeneration creates a sibling branch — both old and new responses preserved. `getBranches(messageId)` returns alternatives. `getHistory()` follows latest leaf.                                                        | Destructive: `_deleteStaleRows` removes old response, re-runs inference. No version history.                                                                                                                                           |
| **FTS5 search**                                      | Every message indexed on insert. Per-session `searchMessages(query)`. Cross-session `SessionManager.search(query)`. `session_search` tool for model self-search.                                                                                                  | Not available.                                                                                                                                                                                                                         |
| **Multi-session**                                    | `SessionManager` with create, list, delete, rename, fork, usage tracking. Namespaced context blocks per session. Cross-session search.                                                                                                                            | One conversation per DO instance.                                                                                                                                                                                                      |
| **Structured overrides**                             | `getModel()`, `getSystemPrompt()`, `getTools()`, `getMaxSteps()`, `configureSession()`, `assembleContext()` — each has clear defaults and a single responsibility. Minimal subclass is 3 lines.                                                                   | Single `onChatMessage(onFinish, options?)` override. Must wire `this.messages`, `convertToModelMessages`, `pruneMessages`, `streamText`, `toUIMessageStreamResponse` manually every time.                                              |
| **Sub-agent RPC**                                    | `chat(userMessage, callback, options?)` — parent agent drives sub-agent turns over Durable Object RPC with streaming via `StreamCallback`.                                                                                                                        | Not available.                                                                                                                                                                                                                         |
| **`onChatMessage` signature**                        | `(options?) → StreamableResult` — no unused `onFinish` callback, no HTTP `Response` abstraction mismatch.                                                                                                                                                         | `(onFinish, options?) → Response \| undefined` — `onFinish` is always a no-op internally, `Response` is consumed as a stream (never sent over HTTP). See [chat-api.md §S1](./chat-api.md#issue-s1-onchatmessage-signature-is-awkward). |
| **Agent Skills**                                     | `getSkills()` over `agents/skills`: Workspace, R2, or manifest sources. Model sees skill metadata in system prompt, loads full content with `activate_skill`.                                                                                                     | Not available.                                                                                                                                                                                                                         |
| **Dynamic config**                                   | `configure(config)` / `getConfig()` with typed `Config` parameter. Persisted across restarts.                                                                                                                                                                     | Not available.                                                                                                                                                                                                                         |
| **Extension system**                                 | `ExtensionManager` — sandboxed Worker tools loaded at runtime, permission-gated network/workspace access, hot-loadable via `load_extension` tool.                                                                                                                 | Not available.                                                                                                                                                                                                                         |
| **`assembleContext` returns `{ system, messages }`** | System prompt is composed from context blocks + compaction summaries, returned alongside model messages. Clean separation.                                                                                                                                        | System prompt is inlined in the `streamText` call inside `onChatMessage`. No structured composition.                                                                                                                                   |

---

## Remaining Gaps

Features from AIChatAgent that Think still needs. Session doesn't solve these — they're in the execution layer.

### Gap 1: `continueLastTurn()` — Programmatic continuation

**What it does:** Trigger a new LLM call that appends to the last assistant message rather than creating a new one. The LLM sees the full conversation (including the partial assistant response) and continues from where it left off.

**Why Think needs it:** Building block for chat recovery (#2). Also enables "generate more" buttons, agent self-correction, and subclass-driven continuation.

**Implementation with Session:** Session's tree structure makes this clean — the continuation appends as a child of the same parent the original assistant message was parented to. `getHistory()` follows the latest leaf, so the continued response replaces the interrupted one in the active path. Needs chunk rewriting (strip `messageId` from `start` chunks) so clients append to the existing message.

**Depends on:** Nothing (can implement standalone).

**Effort:** Medium. Needs turn queue integration, chunk rewriting, and a `continuation: true` flag wired through the pipeline.

### Gap 2: `chatRecovery` / `onChatRecovery` — Durability

**What it does:** Wraps every chat turn in `runFiber()`. If the DO is evicted mid-stream, the fiber recovers on restart: reconstructs partial response from stored chunks, calls `onChatRecovery()` for provider-specific recovery logic, then schedules `continueLastTurn()`.

**Why Think needs it:** Long-running LLM calls (30–120+ seconds with tool chains) can be interrupted by DO eviction. Without fiber wrapping, the stream is lost with no recovery path.

**Implementation with Session:** `onChatRecovery` receives a `ChatRecoveryContext` with `messages` from `session.getHistory()`, `partialText`/`partialParts` from stored chunks, and `recoveryData` from `this.stash()`. The `_chatRecoveryContinue` scheduler uses `waitUntilStable()` (#3) then calls `continueLastTurn()` (#1). `targetAssistantId` guard prevents stale continuations.

**Depends on:** `continueLastTurn` (#1), `waitUntilStable` (#3).

**Effort:** Medium-high. Four turn paths need fiber wrapping (WebSocket, auto-continuation, programmatic, `continueLastTurn`). Recovery pipeline needs `_handleInternalFiberRecovery` override, `ChatRecoveryContext` construction, and `schedule(0, "_chatRecoveryContinue")`.

### Gap 3: `waitUntilStable()` / `hasPendingInteraction()`

**What it does:** `hasPendingInteraction()` checks whether any message has a tool part in `input-available` or `approval-requested` state. `waitUntilStable()` combines turn queue drain with pending interaction polling, with a configurable timeout.

**Why Think needs it:** Prerequisite for safe chat recovery — you can't continue if the client hasn't responded to a pending tool call. Also useful for programmatic agents and test harnesses.

**Implementation with Session:** Check `session.getHistory()` for pending tool states. Session's `getHistory()` returns the current path including compaction overlays — tool states are always fresh.

**Depends on:** Nothing.

**Effort:** Low. Mostly logic, no storage changes.

### Gap 4: `saveMessages()` — Programmatic turn entry

**What it does:** Inject messages and trigger a model turn from within the agent — without a WebSocket request. Accepts static messages or a callback `(currentMessages) => newMessages`. Waits for active turns, persists, runs turn, returns `{ requestId, status }`.

**Why Think needs it:** Proactive agents (scheduled responses), webhook-triggered turns, `onChatResponse` chaining, notification-driven interactions. The existing `chat()` method serves sub-agent RPC, but there's no equivalent for internal programmatic use.

**Implementation with Session:** `session.appendMessage()` for persistence, then run a programmatic turn via the turn queue. Generation guards prevent stale turns after clear.

**Depends on:** Nothing (can implement standalone, but most useful with `onChatResponse`).

**Effort:** Medium. Needs turn queue integration and generation tracking.

### Gap 5: `onChatResponse` — Post-turn lifecycle hook

**What it does:** Called after every turn completion (WebSocket, `saveMessages`, auto-continuation) once the assistant message is persisted and the turn lock released. Receives `ChatResponseResult` with message, requestId, continuation flag, and status. Safe to call `saveMessages` from inside (re-entrancy guard prevents recursive hooks).

**Why Think needs it:** Observability, analytics, chaining behavior, usage tracking via `SessionManager.addUsage()`, refreshing system prompt after context block changes.

**Already designed in:** [sessions.md](./sessions.md) — API surface is defined. Implementation is straightforward.

**Depends on:** Nothing.

**Effort:** Low. Wire into existing turn completion paths.

### Gap 6: Regeneration (`regenerate-message` trigger)

**What it does:** Client sends `trigger: "regenerate-message"` with a truncated message list. Server deletes the old response and runs a fresh turn.

**Why Think needs it:** Standard chat UI feature — users expect "regenerate" on responses.

**Implementation with Session:** Session's branching makes this non-destructive. Instead of deleting the old response, append a new assistant message as a sibling branch (same `parentId`). `getHistory()` follows the latest leaf — the new response is the active path. Old response accessible via `getBranches()`.

This is **better** than AIChatAgent's approach: alternatives are preserved, users can browse response versions, and there's no data loss.

**Depends on:** Nothing. Session branching already works.

**Effort:** Low-medium. Parse `trigger: "regenerate-message"` in `_handleChatRequest`, resolve parent ID from message list, run turn with branching semantics.

### Gap 7: `continuation` flag on `ChatMessageOptions`

**What it does:** Let `onChatMessage` know whether it's being called for a continuation (after tool results, after recovery, via `continueLastTurn`) vs a fresh user turn.

**Why Think needs it:** Subclasses can adjust system prompts, select different models, skip expensive context assembly (RAG, memory retrieval), or log different metrics for continuations.

**Status:** Resolved in Phase 0. The `continuation` field is added to AIChatAgent's `OnChatMessageOptions` as a non-breaking addition (see [chat-improvements.md](./chat-improvements.md#non-breaking-additions)). Think imports the shared type from `agents/chat` and sets the flag at its call sites.

**Effort:** Zero for Think — the type and AIChatAgent wiring land in Phase 0.

### Gap 8: `sanitizeMessageForPersistence` hook

**What it does:** User-overridable transform called after built-in sanitization but before Session persistence. For redacting PII, custom compaction, stripping internal metadata.

**Depends on:** Nothing.

**Effort:** Very low. Insert hook call in `_persistAssistantMessage` before `session.appendMessage`/`updateMessage`.

### Gap 9: Custom body persistence

**What it does:** Persist the client's custom `body` fields from the chat request. Available in auto-continuations, programmatic turns, and recovery. Survives hibernation.

**Implementation with current Think storage:** Store in `think_config` table
(same as client tools).

**Depends on:** Nothing.

**Effort:** Very low. Parse `body` from request, store in `think_config`,
restore on turn start.

### Gap 10: `messageConcurrency` strategies

**What it does:** queue (default), latest, merge, drop, debounce for overlapping user submits.

**Why it might matter:** Real-time typing UIs, rapid-fire interactions, search-as-you-type patterns.

**Depends on:** Nothing.

**Effort:** Medium. Significant logic but self-contained.

**Status:** Demand-driven. Don't implement until users request it.

### Gap 11: `resetTurnState` (protected)

**What it does:** Expose turn reset as a protected method for subclasses that need to intercept or customize clear behavior.

**Depends on:** Nothing.

**Effort:** Very low. Extract from `_handleClear`.

---

## Deliberately Skipped

Features from AIChatAgent that Think will **not** implement, with rationale:

| Feature                                                    | Rationale                                                                                                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onFinish` callback on `onChatMessage`                     | Think's signature is cleaner without it. Use `onChatResponse` for post-turn metadata. See [chat-api.md §S1](./chat-api.md#issue-s1-onchatmessage-signature-is-awkward).            |
| `Response` return type                                     | Think uses `StreamableResult` (`toUIMessageStream()`). No HTTP abstraction mismatch. See [chat-api.md §S4](./chat-api.md#issue-s4-response-return-type-couples-to-http-semantics). |
| v4 → v5 message migration                                  | Think is v5-only. No legacy clients.                                                                                                                                               |
| Client message sync (`CF_AGENT_CHAT_MESSAGES` from client) | Session's idempotent `appendMessage` + tree structure handles reconnect scenarios. Full array sync is unnecessary.                                                                 |
| Plaintext response support                                 | `StreamableResult` is the right abstraction. Subclasses that want to return plain text can wrap it in a simple helper.                                                             |
| `maxPersistedMessages`                                     | Replaced by compaction. Compaction is non-destructive and preserves information.                                                                                                   |
| `_persistedMessageCache`                                   | Session's `appendMessage` is idempotent by ID. `updateMessage` is explicit. No skip-unchanged optimization needed.                                                                 |
| ~~Message reconciliation (`reconcileMessages`)~~           | Reverted — Session's idempotent append doesn't catch the optimistic-ID case (#1381). `reconcileMessages` is now shared via `agents/chat` and used by Think too.                    |

---

## Client-Side Improvements

These improve `useAgentChat` for **all** agents (Think and AIChatAgent) and can proceed in parallel with server-side phases. Detailed analysis in [chat-api.md](./chat-api.md).

### High priority

| Issue                   | Description                                                                                                                                                               | Reference                                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Non-suspending hook** | Export `getAgentMessages()` for framework loaders. Add non-suspending variant with `{ isPending, error }`. Support `fallbackMessages` for instant conversation switching. | [chat-api.md §C1](./chat-api.md#issue-c1-suspense-only-initial-message-fetch), [#1011](https://github.com/cloudflare/agents/issues/1011), [#1045](https://github.com/cloudflare/agents/issues/1045) |
| **Tool UI components**  | Export `<MessageParts>` renderer with slot-based customization. Export `getToolPartState()` utility. Eliminate the tool-state-machine boilerplate every app reimplements. | [chat-api.md §C3](./chat-api.md#issue-c3-tool-ui-is-entirely-user-rebuilt-every-time)                                                                                                               |
| **Combined hook**       | `useAgentChat({ agent: "ChatAgent", name: "session-1" })` that manages the WebSocket connection internally. Keep split hooks for advanced use.                            | [chat-api.md §C2](./chat-api.md#issue-c2-two-hook-calls-required-for-basic-setup)                                                                                                                   |

### Medium priority

| Issue                         | Description                                                                                            | Reference                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| **Unified streaming status**  | Make `isStreaming` the primary API. Simplify `status` / `isServerStreaming` / `isStreaming` confusion. | [chat-api.md §C4](./chat-api.md#issue-c4-isserverstreaming-vs-status-is-confusing) |
| **Structured error handling** | Add `onChatError` callback to hook options. Distinguish server vs network errors.                      | [chat-api.md §C5](./chat-api.md#issue-c5-no-structured-error-handling)             |
| **Message rendering helpers** | `<MessageRenderer>` component or `useMessageText`, `useToolParts` hooks.                               | [chat-api.md §X4](./chat-api.md#issue-x4-message-rendering-has-no-helpers)         |

### Low priority

| Issue                           | Description                                                                                                                                          | Reference                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **`addToolOutput` naming**      | Align with AI SDK's `addToolResult` or clearly document distinction.                                                                                 | [chat-api.md §C6](./chat-api.md#issue-c6-addtooloutput-vs-addtoolresult-naming-confusion) |
| **Remove deprecated options**   | `tools`, `experimental_automaticToolResolution`, `toolsRequiringConfirmation`, `autoSendAfterAllConfirmationsResolved` — plan major version removal. | [chat-api.md §X1](./chat-api.md#issue-x1-deprecated-options-accumulating)                 |
| **Remove PartySocket coupling** | Add public `getHttpUrl()` method, remove `@ts-expect-error` internal access.                                                                         |                                                                                           |

### Think-specific client opportunities

| Feature               | Description                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Session status UI** | Session broadcasts `CF_AGENT_SESSION` with `{ phase, tokenEstimate, tokenThreshold }`. Client hook could expose `{ phase, tokenUsage }` for compaction progress bars, token counters.                                                      |
| **Context block UI**  | Expose context blocks to the client. Display "Memory" block contents, show token usage per block, allow manual editing.                                                                                                                    |
| **Branching UI**      | Session's `getBranches(messageId)` returns response alternatives. Client could show "← v1 / v2 / v3 →" navigation for regenerated responses.                                                                                               |
| **Conversation list** | `SessionManager.list()` returns `SessionInfo[]` with metadata. A `useConversations()` hook could power conversation sidebars without custom code. Addresses [chat-api.md §X2](./chat-api.md#issue-x2-no-conversation--session-management). |

---

## Open Questions

### Should `configureSession` be async?

Context block providers might need async init. Currently the builder is sync with lazy resolution — providers are loaded on first access (inside `_ensureReady()`). This works because `getHistory()`, `tools()`, `freezeSystemPrompt()`, etc. all call `_ensureReady()` before accessing providers.

**Resolved:** `configureSession` accepts both sync and async return types (`Session | Promise<Session>`). `onStart` is async and awaits it. The Agent base class supports async `onStart` — it wraps and awaits the user's implementation. Sync implementations work unchanged (a sync return is a valid `Promise<Session>`). Async implementations can read from KV, D1, or R2 before configuring context blocks.

### Should compaction run synchronously or in background?

Currently `appendMessage` triggers auto-compaction synchronously when the token threshold is exceeded. For a chat turn, this adds LLM latency.

**Options:**

- **Sync (current):** Compaction runs inline. Simpler, but adds latency.
- **Background:** `schedule(0, "_compact")` defers to after the turn. No latency, but token count may briefly exceed threshold.
- **Post-turn:** Run compaction in `onChatResponse` after the turn lock is released.

**Leaning:** Post-turn compaction in `onChatResponse`. The turn is complete, messages are persisted, and the compaction runs without blocking the next user interaction. If it fails, non-fatal — the conversation continues uncompacted.

### How does regeneration interact with the wire protocol?

The client sends `trigger: "regenerate-message"` with a truncated message list. AIChatAgent uses `_deleteStaleRows` to remove the old response. Think-on-Session uses branching instead — no deletion.

**Question:** Does the client need to know about branching? Options:

- **Transparent:** Server broadcasts updated `messages` (from `getHistory()`, which follows latest leaf). Client sees the new response replace the old one. `useAgentChat` works unchanged.
- **Branch-aware:** Server sends branch metadata. Client can show "v1 / v2" UI. Requires client-side changes.

**Leaning:** Start transparent (no client changes needed). Add branch awareness later as a Think-specific client feature.

### Multi-session + wire protocol

When `session` is swapped based on `options.body.sessionId`, the existing WebSocket connections are still bound to the DO instance and receiving broadcasts. How should session switching work?

**Options:**

- **Per-request session:** Each `onChatMessage` call can use a different session via `options.body.sessionId`. Broadcasts go to all connections. Client is responsible for filtering by session.
- **Connection-scoped session:** Associate each WebSocket connection with a session ID on connect. Broadcasts are scoped to connections in the same session.
- **Separate DOs:** Each conversation is a separate DO instance (current model). `SessionManager` is only used for within-DO multi-session (sub-agent orchestration, branching).

**Leaning:** Separate DOs for user-facing conversations. `SessionManager` for internal orchestration (sub-agent logs, branching, forking). Don't try to multiplex user-facing sessions in a single DO.

### Should Session be promoted from experimental?

Session graduated to the experimental `agents/sessions` entrypoint and Think now installs it as a Lifecycle capability. The earlier packaging options were resolved as follows:

- **Promote Session** to `agents/memory/session` (or `agents/session`) — stable API, changeset required for changes.
- **Keep experimental** — Think is already `@experimental`, so inheriting experimental Session is consistent.
- **Inline** — Copy Session into `@cloudflare/think` as an internal module. Avoids cross-package coupling but duplicates code.

**Leaning:** Promote Session to stable alongside Think's release. They ship together as a coherent system.
