# Chat API Analysis: AIChatAgent + useAgentChat

A critical analysis of the current `@cloudflare/ai-chat` API surface — both the server-side `AIChatAgent` class and the client-side `useAgentChat` React hook. Identifies pain points, awkward patterns, missing capabilities, and opportunities for improvement.

Related:

- [think-vs-aichat.md](./think-vs-aichat.md) — feature gap analysis between Think and AIChatAgent
- [sessions.md](./sessions.md) — Session integration design for Think
- [think-roadmap.md](./think-roadmap.md) — completed implementation plan, kept as a historical record

---

## Table of Contents

1. [Current API Surface](#current-api-surface)
2. [What Works Well](#what-works-well)
3. [Server-Side Issues](#server-side-issues)
4. [Client-Side Issues](#client-side-issues)
5. [Cross-Cutting Issues](#cross-cutting-issues)
6. [Implications for Think](#implications-for-think)
7. [Summary: Prioritized Improvements](#summary-prioritized-improvements)

---

## Current API Surface

### Server: `AIChatAgent` (`@cloudflare/ai-chat`)

**Override points and properties:**

| Member                               | Type                     | Purpose                             |
| ------------------------------------ | ------------------------ | ----------------------------------- |
| `onChatMessage(onFinish, options?)`  | override                 | Handle chat turn, return `Response` |
| `onChatResponse(result)`             | override                 | Post-turn lifecycle hook            |
| `onChatRecovery(ctx)`                | override                 | Recovery policy after DO eviction   |
| `sanitizeMessageForPersistence(msg)` | override                 | Custom pre-persist transform        |
| `this.messages`                      | `ChatMessage[]`          | Current conversation history        |
| `maxPersistedMessages`               | `number \| undefined`    | Storage cap                         |
| `messageConcurrency`                 | `MessageConcurrency`     | Overlap strategy                    |
| `chatRecovery`                       | `ChatRecoveryConfig`     | Tune always-on durable recovery     |
| `waitForMcpConnections`              | `boolean \| { timeout }` | MCP wait                            |
| `saveMessages(msgs)`                 | method                   | Programmatic turn                   |
| `continueLastTurn(body?)`            | method                   | Continue last assistant message     |
| `persistMessages(msgs)`              | method                   | Persist + broadcast                 |
| `hasPendingInteraction()`            | method                   | Client tool pending check           |
| `waitUntilStable(opts?)`             | method                   | Await quiescence                    |
| `resetTurnState()`                   | method                   | Abort + reset                       |

**`ChatResponseResult` (for `onChatResponse`):**

```typescript
export type ChatResponseResult = {
  message: ChatMessage;
  requestId: string;
  continuation: boolean;
  status: "completed" | "error" | "aborted";
  error?: string;
};
```

### Transport: `WebSocketChatTransport`

Implements the AI SDK's `ChatTransport` interface over WebSocket. Not typically used directly by app code:

```typescript
interface ChatTransport<M extends UIMessage> {
  sendMessages(options: { messages: M[]; ... }): Promise<ReadableStream<UIMessageChunk>>;
  reconnectToStream(options: { chatId: string }): Promise<ReadableStream<UIMessageChunk> | null>;
}
```

The transport maps between `CF_AGENT_USE_CHAT_REQUEST` / `CF_AGENT_USE_CHAT_RESPONSE` WebSocket frames and the `ReadableStream<UIMessageChunk>` that `useChat` consumes. It handles:

- Request ID correlation
- Abort/cancel signaling
- Stream resume handshake
- Tool continuation streams

## What Works Well

### Tool execution model

The preferred pattern (`onToolCall` callback) is clean and well-structured:

```typescript
useAgentChat({
  agent,
  onToolCall: async ({ toolCall, addToolOutput }) => {
    if (toolCall.toolName === "getLocation") {
      const pos = await navigator.geolocation.getCurrentPosition();
      addToolOutput({
        toolCallId: toolCall.toolCallId,
        output: { lat: pos.coords.latitude, lng: pos.coords.longitude }
      });
    }
  }
});
```

The server-side `needsApproval` + client-side `addToolApprovalResponse` flow for human-in-the-loop approval is also well-structured, with the server persisting the approval state and broadcasting `CF_AGENT_MESSAGE_UPDATED` when it changes.

### `body` option

The `body` option on `useAgentChat` — supporting both static objects and dynamic functions — is well-designed:

```typescript
// Static
body: { timezone: "America/New_York", userId: "abc" }

// Dynamic (called on each send)
body: () => ({ token: getAuthToken(), timestamp: Date.now() })
```

On the server, `options.body` is persisted to SQLite and survives hibernation, so tool continuations and recovery flows inherit the original request context. The `prepareSendMessagesRequest` escape hatch provides additional flexibility for advanced cases.

## Server-Side Issues

### Issue S1: `onChatMessage` signature is awkward

**Recommendation:** Drop `onFinish` from the signature. If users need provider finish metadata, they can get it from `onChatResponse` (which already provides richer context) or wire their own `onFinish` into `streamText` inside their override. Accept `StreamableResult | Response` for backward compat.

### Issue S3: `this.messages` is the only context access

The server-side API relies entirely on `this.messages` (a flat `ChatMessage[]`) for conversation history. There are no helper methods for common access patterns:

```typescript
// Every app does this:
const lastAssistant = this.messages.filter((m) => m.role === "assistant").pop();
const recentMessages = this.messages.slice(-10);
const hasPendingTool = this.messages.some(
  (m) =>
    m.role === "assistant" &&
    m.parts.some((p) => "state" in p && p.state === "input-available")
);
```

Think partially addresses this, but the underlying data access is still raw array manipulation.

**Recommendation:** Add helper methods:

- `getLastAssistantMessage(): ChatMessage | undefined`
- `getLastUserMessage(): ChatMessage | undefined`
- `getRecentMessages(n: number): ChatMessage[]`
- `getMessageById(id: string): ChatMessage | undefined`
- Consider a `ConversationContext` object passed to `onChatMessage` that provides these

### Issue S4: `Response` return type couples to HTTP semantics

As noted in S1, the `Response` return type is a leaky abstraction. Beyond the ergonomic issue, it has practical consequences:

**No type safety**: A `Response` provides no compile-time guarantee about what's inside. Users could return `new Response("oops")` or `new Response(JSON.stringify({foo: "bar"}))` and the framework would attempt to parse it.

**Recommendation:** Define a proper return type:

```typescript
type ChatTurnResult =
  | { stream: AsyncIterable<UIMessageChunk> }
  | { text: string }
  | Response; // backward compat
```

Or simply accept `StreamableResult | Response` and detect via duck typing.

### Issue S5: Persistence timing is opaque

The relationship between `onChatMessage` and persistence is complex and not well-documented:

1. **User messages** are persisted _before_ `onChatMessage` is called (inside `persistMessages` during the WebSocket handler).
2. **Assistant messages** are persisted _after_ the stream completes.
3. **Tool approval states** get an early SQL write _during_ streaming (when a tool hits `approval-requested` state) to survive refresh.
4. **`saveMessages`** persists first, then runs `onChatMessage`.

Subclasses have no control over when or how assistant messages are persisted. If a subclass wants to modify the assistant message before persistence (e.g., add metadata), it must use `sanitizeMessageForPersistence` — but that runs after the stream is complete and the message is fully assembled. There's no hook for _during_ streaming.

**Recommendation:** Document the persistence timeline clearly. Consider exposing a `beforePersist(message)` hook or integrating `sanitizeMessageForPersistence` into Think's pipeline.

---

## Client-Side Issues

### Issue C1: Suspense-only initial message fetch

`useAgentChat` uses React's `use()` to suspend while fetching initial messages from `/get-messages`:

```typescript
const initialMessages = initialMessagesPromise
  ? use(initialMessagesPromise) // ← suspends here
  : (optionsInitialMessages ?? []);
```

This creates several problems documented in [#1011](https://github.com/cloudflare/agents/issues/1011) and [#1045](https://github.com/cloudflare/agents/issues/1045):

**Problem 1: No non-suspending option.** There's no `isPending` / `error` return state. Components must be wrapped in `<Suspense>`, and the Suspense boundary location must match the fetch location. This prevents patterns like:

- Fetching in a parent, showing loading in a child
- Keeping the fetch alive when a panel toggles (unmount kills the `use()` suspension)
- Fine-grained loading states (skeleton messages vs full-page spinner)

**Problem 3: No `fallbackMessages`.** Switching between conversations always suspends, even if the user just visited that conversation. There's no SWR-style `fallbackData` / `placeholderData` pattern to show cached messages while revalidating. The issue at [#1045](https://github.com/cloudflare/agents/issues/1045) proposes this pattern:

```typescript
useAgentChat({
  agent,
  fallbackMessages: messageCache.get(conversationId)
});
```

The request cache (`requestCache` Map at module level) provides deduplication across React Strict Mode double-renders, but not stale-while-revalidate semantics.

**Problem 4: No error boundary integration.** If the fetch fails, `use()` throws and must be caught by an Error Boundary. There's no graceful degradation or retry mechanism.

**Recommendation:**

- Add a non-suspending variant that returns `{ messages, isPending, error }` (like TanStack Query's `useQuery`)
- Support `fallbackMessages` for instant conversation switching with background revalidation
- Optionally rename the current suspending version to `useSuspenseAgentChat` (TanStack Query convention)

### Issue C2: Two hook calls required for basic setup

Every app needs both `useAgent` and `useAgentChat`:

```typescript
const agent = useAgent({
  agent: "ChatAgent",
  name: `session-${userId}`,
  onOpen: () => setStatus("connected"),
  onClose: () => setStatus("disconnected"),
  onError: () => setStatus("disconnected")
});

const { messages, sendMessage, clearHistory, status } = useAgentChat({
  agent,
  onToolCall: async ({ toolCall, addToolOutput }) => {
    /* ... */
  }
});
```

This two-step pattern makes sense architecturally (separate connection from chat), but adds friction for the 90% case. The `useAgent` return value is a `PartySocket` with extra fields (`state`, `setState`, `call`, `stub`) — implementation details that leak into every chat app.

**Recommendation:** Provide a combined `useAgentChat({ agent: "ChatAgent", name: "session-1", host })` that manages the connection internally. Keep the split hooks available for advanced use cases (RPC, state management, non-chat agents), but offer a shorthand for the common case. Think could provide `useThinkChat` as its version of this.

### Issue C3: Tool UI is entirely user-rebuilt every time

Every example in the repo reimplements the same tool-state rendering logic. Tool parts have ~8 states, and every app handles them manually.

**Recommendation:**

- Export a `<MessageParts>` component (or `useMessageParts` hook) that handles the state machine with render prop / slot-based customization
- Consider a `<ToolCallCard>` component with sensible defaults and customization slots (header, body, actions, error)

### Issue C4: `isServerStreaming` vs `status` is confusing

`useAgentChat` returns three streaming indicators:

| Field               | Source           | Tracks                                                                 |
| ------------------- | ---------------- | ---------------------------------------------------------------------- |
| `status`            | AI SDK `useChat` | Client-initiated requests only                                         |
| `isServerStreaming` | Agent hook       | Server-initiated streams (saveMessages, auto-continuation, other tabs) |
| `isStreaming`       | Derived          | `status === "streaming" \|\| isServerStreaming`                        |

Users consistently just want to know "is something streaming?" but must understand the distinction. The playground examples use `status === "streaming"` and miss server-initiated streams entirely. Other examples use `isStreaming` correctly but inconsistently.

The AI SDK's `status` field has four values: `"ready"`, `"submitted"`, `"streaming"`, `"error"`. None of these reflect server-initiated activity. When `saveMessages` triggers a turn, the client sees chunks via `broadcastTransition` and `isServerStreaming` goes `true`, but `status` stays `"ready"`.

**Recommendation:** Make `isStreaming` the primary documented API. Consider deprecating direct `status` inspection for streaming detection, or provide clear documentation about when each indicator is meaningful. Alternatively, unify into a single `chatStatus` that covers all states:

```typescript
type ChatStatus =
  | "idle" // No activity
  | "submitting" // Client request in flight
  | "streaming" // Any source streaming (client or server)
  | "awaiting-tool" // Waiting for client tool result or approval
  | "error"; // Last turn errored
```

### Issue C5: No structured error handling

When `onChatMessage` throws on the server, the client receives an error frame:

```typescript
// Server sends:
{ type: "cf_agent_use_chat_response", id, body: error.message, done: true, error: true }
```

On the client, this either:

- Errors the transport's `ReadableStream` (for client-initiated requests)
- Gets processed by `broadcastTransition` with `error: true` (for cross-tab/server streams)

But there's no structured `onChatError` callback in `useAgentChat`. The AI SDK's `useChat` has an `error` state in its return value, but it's unclear how agent-specific errors map to that vs. network errors vs. abort errors.

**Recommendation:** Add `onChatError?: (error: { message: string; requestId: string; source: "server" | "network" }) => void` to `UseAgentChatOptions`. Ensure `error` in the return value distinguishes between chat errors and transport errors.

### Issue C6: `addToolOutput` vs `addToolResult` naming confusion

The hook exposes `addToolOutput` (which calls `addToolResult` internally). The AI SDK exposes `addToolResult` and `addToolApprovalResponse`. The naming is inconsistent:

- `useAgentChat` return: `addToolOutput`, `addToolApprovalResponse`
- AI SDK `useChat` return: `addToolResult`, `addToolApprovalResponse`
- Wire protocol: `CF_AGENT_TOOL_RESULT`

The `addToolOutput` wrapper exists because it also sends the result to the server (AI SDK's `addToolResult` only updates local state). But the naming difference creates confusion — users reading AI SDK docs find `addToolResult`, then discover `useAgentChat` has `addToolOutput` instead.

**Recommendation:** Either align naming with the AI SDK (`addToolResult` that auto-sends to server), or clearly document the distinction. The type `AddToolOutputOptions` also has fields (`state`, `errorText`) that `addToolResult` doesn't, which further diverges the mental models.

### Issue C7: Module-level `requestCache` leaks across instances

The initial message cache is a module-level `Map`:

```typescript
//
const requestCache = new Map<string, Promise<Message[]>>();
```

This is intentional (deduplication across React Strict Mode), but it has side effects:

- Cache keys include `origin + pathname + agent + name` but not `credentials` or `headers`, so different auth contexts share cache entries
- No TTL — cached promises live until the component unmounts and the cleanup effect runs
- In SSR/RSC environments, module-level state persists across requests (request-scoping issues)

**Recommendation:** Consider a WeakRef-based cache or a configurable cache provider. For SSR, the cache should be request-scoped.

---

## Cross-Cutting Issues

### Issue X1: Deprecated options accumulating

The hook has accumulated several deprecated options that add cognitive load and increase bundle size:

| Deprecated Option                       | Replacement                         | Status            |
| --------------------------------------- | ----------------------------------- | ----------------- |
| `tools` (with `execute`)                | `onToolCall` callback               | Still functional  |
| `experimental_automaticToolResolution`  | `onToolCall`                        | Still functional  |
| `toolsRequiringConfirmation`            | `needsApproval` on server tools     | Still functional  |
| `autoSendAfterAllConfirmationsResolved` | `sendAutomaticallyWhen` from AI SDK | Still functional  |
| `JSONSchemaType`                        | `JSONSchema7` from `"ai"`           | Re-exported alias |
| `detectToolsRequiringConfirmation()`    | `needsApproval`                     | Exported function |
| `AITool.inputSchema`                    | `AITool.parameters`                 | Warning on use    |

The deprecated `experimental_automaticToolResolution` codepath alone is ~120 lines of `useEffect` logic (lines 864–992) that processes tool calls, sends results to server, manages local state, and handles re-entrancy — all duplicating what `onToolCall` does more cleanly.

**Recommendation:** Plan a major version that removes these. In the interim, consider moving deprecated functionality to `@cloudflare/ai-chat/compat` to reduce the main bundle. The `tools` option (client-defined tool schemas) still has valid use cases in SDKs/platforms with dynamic tools — consider keeping it but renaming or restructuring.

### Issue X2: No conversation / session management

Both AIChatAgent and Think support only one conversation per Durable Object instance. Multi-conversation apps must:

- Create separate DO instances per conversation (via `name` in `useAgent`)
- Manage conversation listing/metadata in the Worker entrypoint or a separate store
- Handle routing, access control, and lifecycle themselves

There's no:

- `listConversations(userId)` — users build this with KV/D1
- Conversation metadata (title, created_at, last_message_at, message_count)
- Archive/delete conversation
- Client-side `useConversationList()` hook

The examples handle this minimally — most use a single hardcoded conversation name or derive it from user ID.

**Recommendation:** This is a feature gap, not an API bug. Consider providing:

- A `ConversationManager` Worker helper that wraps DO instance lifecycle
- Metadata stored in the DO's SQLite (auto-maintained `last_message_at`, message count)
- A `/conversations` HTTP endpoint pattern
- A `useConversations()` client hook

### Issue X3: No typed integration between chat and RPC

`useAgent` provides typed RPC (`call`, `stub`) for invoking methods on the agent:

```typescript
const agent = useAgent<MyAgent>({ agent: "MyAgent", name: "room" });
agent.call("setPreferences", { theme: "dark" }); // typed
```

But `useAgentChat` doesn't integrate with RPC. If an app needs both chat and custom methods (common for agents with configuration, side-panel actions, etc.), it must juggle both APIs:

```typescript
const agent = useAgent<MyAgent>({ agent: "MyAgent", name: "room" });
const chat = useAgentChat({ agent });

// Chat via hook
chat.sendMessage(...);

// Config via RPC — different API surface, same connection
await agent.call("setPreferences", { theme: "dark" });
```

Think's `configure()` / `getConfig()` is a step toward typed configuration, but it's a separate mechanism from RPC.

**Recommendation:** Consider a unified hook that exposes both chat and RPC surfaces. Or provide a `useAgentRPC(agent)` hook that shares the connection with `useAgentChat`.

### Issue X4: Message rendering has no helpers

The AI SDK's `UIMessage` uses a `parts`-based structure with many part types:

```typescript
type UIMessage = {
  id: string;
  role: "user" | "assistant";
  parts: Array<
    | { type: "text"; text: string }
    | { type: "reasoning"; reasoning: string }
    | { type: "tool-invocation"; toolCallId: string; toolName: string; state: string; ... }
    | { type: "source"; source: { ... } }
    | { type: "file"; data: string; mimeType: string }
    | { type: "step-start" }
    // ...
  >;
};
```

Every app must implement its own `parts.map(...)` renderer. Common needs that are reimplemented everywhere:

- Text rendering with markdown
- Reasoning collapse/expand
- Tool state machine UI
- Source/citation rendering
- File/image display
- Step boundary visualization
- "Thinking..." placeholder for empty streaming messages

**Recommendation:** Export a `<MessageRenderer>` component with slot-based customization:

```typescript
<MessageRenderer
  message={message}
  renderText={(part) => <Markdown>{part.text}</Markdown>}
  renderTool={(part, helpers) => <ToolCard part={part} {...helpers} />}
  renderReasoning={(part) => <CollapsibleReasoning>{part.reasoning}</CollapsibleReasoning>}
/>
```

Or export utility hooks: `useMessageText(message)`, `useToolParts(message)`, `useReasoning(message)`.

### Issue X5: Stream resume complexity

The stream resume system works correctly but is complex across three layers:

1. **Server**: `ResumableStream` buffers chunks in SQLite, `onConnect` sends `STREAM_RESUMING`, ACK handler replays chunks
2. **Transport**: `reconnectToStream` → `STREAM_RESUME_REQUEST` → wait for `STREAM_RESUMING` or `STREAM_RESUME_NONE` → `STREAM_RESUME_ACK` → `_createResumeStream`
3. **Hook**: `onAgentMessage` handles `STREAM_RESUMING` / `STREAM_RESUME_NONE` fallbacks, `broadcastTransition` processes replay chunks with `replay: true` / `replayComplete: true` flags, `localRequestIdsRef` prevents duplicate handling

The tool continuation variant adds another code path (`expectToolContinuation` → `_createToolContinuationStream`), and the hook has a 5-second timeout for resume that silently resolves to `null`.

This complexity is mostly internal and doesn't leak to users (the `resume: true` default handles everything). But it makes debugging resume issues very difficult, and the fallback path in `onAgentMessage` (lines 1218–1244) that handles `STREAM_RESUMING` when the transport isn't expecting it is particularly subtle.

**Recommendation:** Consider consolidating resume into a single `ResumeManager` that encapsulates the state machine across transport and hook. Add debug logging (gated behind a flag) for resume lifecycle events.

---

## Implications for Think

> **Updated:** The analysis below was written before Session integration. That work is complete; see [think.md](./think.md) for how Think works today and [think-roadmap.md](./think-roadmap.md) for the historical plan. Key changes:
>
> - Session solves S3 (message access helpers — `getMessage`, `getLatestLeaf`, `getBranches`, `getPathLength`)
> - The parent-directory plus one-conversation-Durable-Object pattern solves X2; Sessions deliberately does not own the directory
> - Context blocks provide structured system prompt composition — beyond what `getSystemPrompt()` alone offers
> - Compaction provides conversation length management — replacing `maxPersistedMessages`
> - Branching provides non-destructive regeneration — better than AIChatAgent's delete-and-rerun

### What Think should adopt from AIChatAgent

See [think-vs-aichat.md](./think-vs-aichat.md) for the full gap analysis. The high-priority items are:

- `chatRecovery` / `onChatRecovery` (fiber-wrapped turns)
- `continueLastTurn()` (continuation as message append)
- `saveMessages()` (programmatic turn entry)
- `onChatResponse` (post-turn lifecycle hook)

### What Think should NOT adopt

1. **The `onFinish` parameter.** If Think adds post-turn metadata, it should go through `onChatResponse` or a dedicated hook, not a callback parameter.

2. **The `Response` return type.** Think's `StreamableResult` is the right abstraction. If backward compat with `Response` is needed, accept both via duck typing.

3. **Deprecated-on-arrival options.** Think should not add `tools` (client tool schemas in hook), `toolsRequiringConfirmation`, or `experimental_automaticToolResolution`. The `onToolCall` + `needsApproval` pattern is the right API.

### Where Think can lead

2. **Sub-agent RPC (`chat()`).** AIChatAgent doesn't have this. The `chat(userMessage, callback, options?)` method for parent agents to drive sub-agent turns via RPC is a genuine differentiator for multi-agent architectures. This should be enhanced with `saveMessages`-equivalent programmatic turns.

3. **Context blocks and compaction.** Sessions gives Think non-destructive compaction and `agents/context` gives it persistent, LLM-writable prompt blocks. AIChatAgent has neither. See [sessions.md](./sessions.md) and [../docs/think/context.md](../docs/think/context.md).

4. **Branching and regeneration.** Session's tree-structured messages provide non-destructive regeneration (alternatives preserved via branches) — strictly better than AIChatAgent's delete-and-rerun approach.

5. **Conversation directories and search.** User-facing conversation lifecycle and cross-conversation search belong in a parent directory Durable Object. Sessions provides per-conversation FTS and path forking without embedding a global registry.

6. **Dynamic configuration (`configure()` / `getConfig()`).** This is a cleaner pattern than `body` persistence for agent-level settings. It should coexist with `body` (per-request context) rather than replacing it.

7. **Extension system.** `ExtensionManager` + sandboxed Worker tools are unique to Think and have no AIChatAgent equivalent. These should be preserved.

8. **Client layer improvements.** The client-side issues (C1–C8) affect both Think and AIChatAgent equally since they share `useAgentChat`. Think could provide `useThinkChat` as an enhanced combined hook that simplifies setup and adds Think-specific features (config management, extension UI, context block display, branching navigation, session switching).

---

## Summary: Prioritized Improvements

### Tier 1: High impact, fix the pain

| #   | Issue                                                   | Impact                                                       | Effort         |
| --- | ------------------------------------------------------- | ------------------------------------------------------------ | -------------- |
| C1  | Non-suspending hook + exported fetch + fallbackMessages | Unblocks framework integration, fixes conversation switching | Medium         |
| S1  | Drop `onFinish` from `onChatMessage` signature          | Cleaner API, less confusion                                  | Low (breaking) |
| C3  | Tool UI components / utilities                          | Eliminates most repeated code across apps                    | Medium         |
| C2  | Combined `useAgentChat` with built-in connection        | Removes boilerplate for 90% of apps                          | Medium         |

### Tier 2: Significant quality-of-life

| #   | Issue                                             | Impact                                     | Effort |
| --- | ------------------------------------------------- | ------------------------------------------ | ------ |
| C4  | Unified streaming status                          | Eliminates subtle streaming detection bugs | Low    |
| S4  | Accept `StreamableResult \| Response` return type | Better abstraction, Think alignment        | Medium |
| X4  | Message rendering helpers                         | Reduces boilerplate for every chat UI      | Medium |
| C5  | Structured error handling on client               | Proper error UX                            | Low    |

### Tier 3: Polish and completeness

| #   | Issue                                     | Impact                                   | Effort         |
| --- | ----------------------------------------- | ---------------------------------------- | -------------- |
| S3  | Message access helpers                    | Convenience, less raw array manipulation | Low            |
| X1  | Remove deprecated options (major version) | Cleaner API surface, smaller bundle      | Medium         |
| C6  | `addToolOutput` naming alignment          | Reduces confusion with AI SDK docs       | Low (breaking) |
| X2  | Conversation management helpers           | Supports multi-conversation apps         | High           |
| X3  | Chat + RPC integration                    | Unified agent interaction                | Medium         |
| S5  | Document persistence timeline             | Clarity for advanced users               | Low            |

### Tier 4: Architectural evolution

| #   | Issue                                 | Impact                         | Effort |
| --- | ------------------------------------- | ------------------------------ | ------ |
| C7  | Request cache improvements (SSR, TTL) | SSR correctness, cache hygiene | Medium |
