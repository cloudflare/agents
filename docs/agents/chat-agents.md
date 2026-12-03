# Chat Agents

Build AI-powered chat interfaces with `AIChatAgent` and `useAgentChat`. Messages are automatically persisted to SQLite, streams resume on disconnect, and tool calls work across server and client.

## Overview

`@cloudflare/ai-chat` provides two main exports:

| Export         | Import                      | Purpose                                                        |
| -------------- | --------------------------- | -------------------------------------------------------------- |
| `AIChatAgent`  | `@cloudflare/ai-chat`       | Server-side agent class with message persistence and streaming |
| `useAgentChat` | `@cloudflare/ai-chat/react` | React hook for building chat UIs                               |

Built on the [AI SDK](https://ai-sdk.dev) and Cloudflare Durable Objects, you get:

- **Automatic message persistence** — conversations stored in SQLite, survive restarts
- **Resumable streaming** — disconnected clients resume mid-stream without data loss
- **Real-time sync** — messages broadcast to all connected clients via WebSocket
- **Tool support** — server-side, client-side, and human-in-the-loop tool patterns
- **Data parts** — attach typed JSON (citations, progress, usage) to messages alongside text
- **Row size protection** — automatic compaction when messages approach SQLite limits

## Quick Start

### Install

```sh
npm install @cloudflare/ai-chat agents ai @ai-sdk/react workers-ai-provider
```

### Server

```typescript
import { AIChatAgent } from "@cloudflare/ai-chat";
import { createWorkersAI } from "workers-ai-provider";
import { streamText, convertToModelMessages } from "ai";

export class ChatAgent extends AIChatAgent {
  async onChatMessage() {
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      messages: await convertToModelMessages(this.messages)
    });

    return result.toUIMessageStreamResponse();
  }
}
```

### Client

```tsx
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";

function Chat() {
  const agent = useAgent({ agent: "ChatAgent" });
  const { messages, sendMessage, status } = useAgentChat({ agent });

  return (
    <div>
      {messages.map((msg) => (
        <div key={msg.id}>
          <strong>{msg.role}:</strong>
          {msg.parts.map((part, i) =>
            part.type === "text" ? <span key={i}>{part.text}</span> : null
          )}
        </div>
      ))}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const input = e.currentTarget.elements.namedItem(
            "input"
          ) as HTMLInputElement;
          sendMessage({ text: input.value });
          input.value = "";
        }}
      >
        <input name="input" placeholder="Type a message..." />
        <button type="submit" disabled={status === "streaming"}>
          Send
        </button>
      </form>
    </div>
  );
}
```

### Wrangler Config

```jsonc
// wrangler.jsonc
{
  "ai": { "binding": "AI" },
  "durable_objects": {
    "bindings": [{ "name": "ChatAgent", "class_name": "ChatAgent" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ChatAgent"] }]
}
```

The `new_sqlite_classes` migration is required — `AIChatAgent` uses SQLite for message persistence and stream chunk buffering.

## How It Works

```
┌──────────┐               WebSocket                ┌──────────────┐
│  Client  │ ◀──────────────────────────────────▶   │ AIChatAgent  │
│          │                                        │              │
│ useAgent │   CF_AGENT_USE_CHAT_REQUEST ──────▶    │ onChatMessage│
│    Chat  │                                        │              │
│          │   ◀────── CF_AGENT_USE_CHAT_RESPONSE   │  streamText  │
│          │          (UIMessageChunk stream)       │              │
│          │                                        │   SQLite     │
│          │   ◀────── CF_AGENT_CHAT_MESSAGES       │  (messages,  │
│          │          (broadcast to all clients)    │   chunks)    │
└──────────┘                                        └──────────────┘
```

1. The client sends a message via WebSocket
2. `AIChatAgent` persists messages to SQLite and calls your `onChatMessage` method
3. Your method returns a streaming `Response` (typically from `streamText`)
4. Chunks stream back over WebSocket in real-time
5. When the stream completes, the final message is persisted and broadcast to all connections

## Server API

### `AIChatAgent`

Extends `Agent` from the `agents` package. Manages conversation state, persistence, and streaming.

```typescript
import { AIChatAgent } from "@cloudflare/ai-chat";

export class ChatAgent extends AIChatAgent {
  // Access current messages
  // this.messages: ChatMessage[]

  // Limit stored messages (optional)
  maxPersistedMessages = 200;

  // Collapse overlapping user submits to the latest one (optional)
  // messageConcurrency = "latest";

  async onChatMessage(onFinish?, options?) {
    // onFinish: optional callback for streamText (cleanup is automatic)
    // options.abortSignal: cancel signal
    // options.body: custom data from client
    // Return a Response (streaming or plain text)
  }
}
```

### `onChatMessage`

This is the main method you override. It receives the conversation context and should return a `Response`.

**Streaming response** (most common):

```typescript
async onChatMessage() {
  const workersai = createWorkersAI({ binding: this.env.AI });

  const result = streamText({
    model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    system: "You are a helpful assistant.",
    messages: await convertToModelMessages(this.messages)
  });

  return result.toUIMessageStreamResponse();
}
```

**Plain text response**:

```typescript
async onChatMessage() {
  return new Response("Hello! I am a simple agent.", {
    headers: { "Content-Type": "text/plain" }
  });
}
```

**Accessing custom body data and request ID**:

```typescript
async onChatMessage(_onFinish, options) {
  const { timezone, userId } = options?.body ?? {};
  // Use these values in your LLM call or business logic

  // options.requestId — unique identifier for this chat request,
  // useful for logging and correlating events
  console.log("Request ID:", options?.requestId);
}
```

### `this.messages`

The current conversation history, loaded from SQLite. This is an array of `UIMessage` objects from the AI SDK. Messages are automatically persisted after each interaction.

### `maxPersistedMessages`

Cap the number of messages stored in SQLite. When the limit is exceeded, the oldest messages are deleted. This controls storage only — it does not affect what is sent to the LLM.

```typescript
export class ChatAgent extends AIChatAgent {
  maxPersistedMessages = 200;
}
```

To control what is sent to the model, use the AI SDK's `pruneMessages()`:

```typescript
import { streamText, convertToModelMessages, pruneMessages } from "ai";

async onChatMessage() {
  const workersai = createWorkersAI({ binding: this.env.AI });

  const result = streamText({
    model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    messages: pruneMessages({
      messages: await convertToModelMessages(this.messages),
      reasoning: "before-last-message",
      toolCalls: "before-last-2-messages"
    })
  });

  return result.toUIMessageStreamResponse();
}
```

### `messageConcurrency`

Controls what happens when a new `sendMessage()` submit arrives while another
chat turn is already active or queued.

| Value                           | Behavior                                                             |
| ------------------------------- | -------------------------------------------------------------------- |
| `"queue"`                       | Process every submit in order (default, existing behavior)           |
| `"latest"`                      | Keep only the newest overlapping submit                              |
| `"merge"`                       | Collapse overlapping queued user messages into one follow-up submit  |
| `"drop"`                        | Ignore overlapping submits entirely                                  |
| `{ strategy: "debounce", ... }` | Wait for a quiet period, then run only the latest overlapping submit |

```typescript
export class ChatAgent extends AIChatAgent {
  messageConcurrency = "latest";
}
```

Debounce uses the same trailing-edge semantics as chat apps that wait for the
user to finish sending a burst of short messages:

```typescript
export class ChatAgent extends AIChatAgent {
  messageConcurrency = {
    strategy: "debounce",
    debounceMs: 1000
  };
}
```

**Choosing a strategy:**

- Building a focused assistant where each turn matters? Use `"latest"` — the user can correct themselves mid-stream and only the final message gets a response.
- Building a messaging or chat app where every message should be processed? Use `"queue"` (default) or `"merge"` to collapse rapid-fire messages into one turn.
- Want to prevent accidental double-sends? Use `"drop"` — overlapping submits are rejected and the client rolls back.
- Users send bursts of short messages (like a messaging app)? Use `"debounce"` to wait for a quiet window before responding.

**What the user sees:**

- `"queue"` — every message gets its own assistant response, in order. Standard chat behavior.
- `"latest"` — all user messages appear in the transcript, but only the last overlapping message gets an assistant response. Earlier overlapping messages sit in the history with no reply.
- `"merge"` — overlapping user messages are collapsed into one combined message in the transcript, which gets a single assistant response.
- `"drop"` — the overlapping message briefly appears (optimistic), then disappears when the server sends back the rollback.
- `"debounce"` — same as `"latest"`, but the response waits for a quiet period before starting.

A message that arrives while a turn runs waits until its own turn starts before it is stored. Each turn answers its own message, and the transcript reads `U1, A1, U2, A2`, never `U1, U2, A1`:

- `this.messages`, and the messages `onChatMessage` builds its request from, gain the waiting message only when its turn starts. The turn running now never sees it.
- Every tab sees the message at once. The message list the agent sends ends with it, and names it in `queuedMessageIds`. `useAgentChat` draws it after the reply that is streaming, and draws it once when it is stored. `setMessages` can hide a queued message in one tab, but it does not withdraw it: stop its request for that.
- Under `"latest"`, `"merge"` and `"debounce"`, a superseded message is stored when its turn would have started, just before the message that superseded it. Under `"merge"` the messages are then collapsed into one.
- A message whose request is stopped while it waits is stored at the same point, with no reply. A clear while it waits drops it: it is never stored.
- A tool result for the reply that streams while a message waits does not continue that reply: the waiting message was sent first, so its turn runs first and reads the result (`chat:continuation:dropped` with `moved_on`).

Notes:

- This setting only applies to overlapping `sendMessage()` submits (`trigger: "submit-message"`)
- `regenerate()`, tool continuations, approvals, clears, and programmatic `saveMessages()` calls keep the existing serialized behavior
- `"latest"` and `"debounce"` still persist the skipped user messages in `this.messages`; they only suppress extra model turns. They are stored when their turn would have started.
- `"drop"` rejects the overlapping submit before it is persisted

### `waitForMcpConnections`

Controls whether `AIChatAgent` waits for MCP server connections to settle before calling `onChatMessage`. This ensures `this.mcp.getAITools()` returns the full set of tools, especially after Durable Object hibernation when connections are being restored in the background.

| Value                 | Behavior                                      |
| --------------------- | --------------------------------------------- |
| `{ timeout: 10_000 }` | Wait up to 10 seconds (default)               |
| `{ timeout: N }`      | Wait up to `N` milliseconds                   |
| `true`                | Wait indefinitely until all connections ready |
| `false`               | Do not wait (old behavior before 0.2.0)       |

```typescript
export class ChatAgent extends AIChatAgent {
  // Default — waits up to 10 seconds
  // waitForMcpConnections = { timeout: 10_000 };

  // Wait forever
  waitForMcpConnections = true;

  // Disable waiting
  waitForMcpConnections = false;
}
```

For lower-level control, call `this.mcp.waitForConnections()` directly inside your `onChatMessage` instead.

### `persistMessages` and `saveMessages`

For advanced cases (schedule callbacks, webhook handlers, background tasks),
you can manually persist messages or queue programmatic turns:

```typescript
// Persist messages without triggering a new response
await this.persistMessages(messages);

// Persist messages AND trigger onChatMessage
await this.saveMessages([...this.messages, newMessage]);

// Functional form: derive from latest transcript at execution time
// (e.g., from a schedule() callback or webhook handler)
await this.saveMessages((messages) => [...messages, syntheticMessage]);
```

Use the functional form when background work needs to append or transform
messages against the latest persisted transcript when the turn actually starts.
This avoids stale baselines when multiple `saveMessages()` calls queue up
behind active work.

`persistMessages()` is the method your own code calls. A turn stores its
messages directly, so an override of `persistMessages()` does not see a turn's
writes. To change what a turn stores, override
[`sanitizeMessageForPersistence()`](#sanitizemessageforpersistence); to act
after a reply is stored, use [`onChatResponse`](#onchatresponse).

`saveMessages()` returns `{ requestId, status, error? }`. The `status` is
`"completed"` when the turn ran, `"error"` when the stream reported an error,
`"skipped"` when a clear reached it, waiting or running, or when
`onChatMessage` returned no response, or `"aborted"` when an external
`AbortSignal` cancelled it before completion. A skipped turn keeps nothing. When `status` is
`"error"`, `error` contains the stream error message when available.

Pass `options.signal` to cancel the turn from outside. Useful for forwarding
an upstream `AbortSignal` (e.g. an AI SDK tool `execute`'s `abortSignal` on a
parent agent) into a child DO's `saveMessages` call without knowing the
internally-generated request id:

```typescript
const result = await this.saveMessages([...this.messages, newMessage], {
  signal: abortController.signal
});
if (result.status === "aborted") {
  // Partial chunks already streamed are persisted; the inference
  // loop terminated when the signal aborted.
}
```

A stopped turn ends `aborted` whatever reason the abort carries. `abort()`, `abort("moved on")` and `abort(new Error("moved on"))` are the same stop, and so are `abortRequest(id, reason)` and a client's cancel. Code that waits on the turn's `abortSignal` fails with that reason when the turn is stopped, in `onChatMessage` or in the model call. That failure is the stop: `onError` is not called for it, clients get no error frame, and `onChatResponse` reports `status: "aborted"` when a reply had started.

The same `options.signal` is accepted by `continueLastTurn()`. See
[`cloudflare/agents#1406`](https://github.com/cloudflare/agents/issues/1406)
for the agent-tool orchestration pattern that motivated the API, and
[Agent Tools](./agent-tools.md) for using `AIChatAgent` and Think subclasses as
retained, streaming tools.

### `onChatResponse`

Called after a chat turn reaches a terminal state. Override this to react when the agent finishes responding — broadcast state, process queued work, track analytics, or trigger follow-up messages. Successful turns and errors that produced partial assistant chunks persist the assistant message before the hook runs; errors that occur before any assistant chunks still fire the hook with an empty assistant message and `status: "error"`.

```typescript
import { AIChatAgent, type ChatResponseResult } from "@cloudflare/ai-chat";

export class ChatAgent extends AIChatAgent {
  protected async onChatResponse(result: ChatResponseResult) {
    if (result.status === "completed") {
      this.broadcast(JSON.stringify({ streaming: false }));
    }
  }
}
```

The turn lock is released before `onChatResponse` runs, so it is safe to call `saveMessages` from inside the hook. This enables sequential queue processing:

```typescript
protected async onChatResponse(result: ChatResponseResult) {
  if (result.status === "completed" && this.workQueue.length > 0) {
    const next = this.workQueue.shift()!;
    await this.saveMessages([
      ...this.messages,
      { id: nanoid(), role: "user", parts: [{ type: "text", text: next }] }
    ]);
  }
}
```

When `saveMessages` is called from `onChatResponse`, the inner turn's response is automatically drained — `onChatResponse` fires again for the inner response, allowing the queue to progress naturally. This continues until the queue is empty.

Responses triggered from inside `onChatResponse` do not fire the hook concurrently. They are drained sequentially after the outer hook returns.

**`ChatResponseResult` fields:**

| Field          | Type                                  | Description                                                                                                                    |
| -------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `message`      | `UIMessage`                           | The finalized assistant message from this turn. Error turns can provide an empty assistant message if no chunks were produced. |
| `requestId`    | `string`                              | The request ID associated with this turn                                                                                       |
| `continuation` | `boolean`                             | Whether this turn was a continuation (auto-continue)                                                                           |
| `status`       | `"completed" \| "error" \| "aborted"` | How the turn ended                                                                                                             |
| `error`        | `string \| undefined`                 | Error message when `status` is `"error"`                                                                                       |

`onChatResponse` fires for all turn completion paths: WebSocket chat requests, `saveMessages`, and auto-continuation after tool results or approvals.

### Turn coordination helpers

`AIChatAgent` serializes chat turns — WebSocket requests, tool continuations,
`saveMessages()` calls all run one at a time. Most subclasses do not need to
think about this; the SDK handles the queuing automatically. If you configure
`messageConcurrency`, that policy decides which overlapping `sendMessage()` submits
make it into the queue.

Coordination becomes relevant when your subclass runs code **outside** the
normal `onChatMessage()` flow — for example, a `schedule()` callback that
injects a message, a workflow-switching method, or a custom clear handler that
scopes deletes to a particular workflow. In these situations, the subclass
needs to know whether the conversation is mid-stream or waiting on user input
before it can safely act on `this.messages`.

Three protected helpers cover these cases:

| Helper                    | Returns            | When to use                                                                                                                     |
| ------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `waitUntilStable()`       | `Promise<boolean>` | Before reading or writing messages — waits for any active stream, pending tool interactions, and queued continuations to finish |
| `resetTurnState()`        | `void`             | When discarding the current conversation state — aborts the active stream and invalidates queued continuations                  |
| `hasPendingInteraction()` | `boolean`          | When you need a synchronous check for whether a tool is waiting on user input or approval                                       |

#### How the turn lifecycle works

A chat turn starts when a WebSocket message or `saveMessages()` call enters the
queue and ends after the `_reply()` stream
finishes and the final assistant message is persisted. If a tool result or
approval arrives with
`autoContinue: true`, a continuation turn is queued automatically — the
conversation is not stable until that continuation finishes too.

A pending interaction is different from an active turn. The stream has finished,
but a tool part in the assistant message is in `input-available` or
`approval-requested` state — the SDK is waiting for the client to send a result
or approval. Until the user responds, `this.messages` reflects the pending
state.

`waitUntilStable()` handles both cases: it drains the turn queue, checks for
pending interactions, waits for any in-flight tool applies, and loops until
nothing is left. It only returns `true` once the conversation is genuinely
idle.

#### Waiting before injecting messages

The most common pattern is a `schedule()` callback or `onConnect()` method that
needs to inject a synthetic message into the conversation. Call
`waitUntilStable()` before reading `this.messages` or calling `saveMessages()`:

```typescript
async onTaskComplete(payload: { result: string }) {
  const ready = await this.waitUntilStable({ timeout: 30_000 });
  if (!ready) return; // timed out — a pending interaction was not resolved

  const syntheticMessage = {
    id: nanoid(),
    role: "user" as const,
    parts: [{ type: "text" as const, text: `Task result: ${payload.result}` }]
  };

  await this.saveMessages((messages) => [...messages, syntheticMessage]);
}
```

Always pass a `timeout`. Without one, `waitUntilStable()` waits indefinitely —
if a tool is pending user approval and the user closes their browser, the
promise never resolves. The timeout lets you fail gracefully and retry later.

When `waitUntilStable()` returns `true`, `this.messages` is safe to read and
`saveMessages()` will not overlap with another turn. When it returns `false`,
the conversation is still in flux and you should not assume message state is
settled.

#### Checking pending interactions synchronously

`hasPendingInteraction()` is a synchronous check — it scans `this.messages`
for any assistant message with a tool part in `input-available` or
`approval-requested` state. Use it when you need to branch without awaiting:

```typescript
async onConnect(connection, ctx) {
  if (this.hasPendingInteraction()) {
    connection.send(JSON.stringify({
      type: "status",
      message: "Waiting for your input on a pending tool action"
    }));
  }
}
```

This does not tell you whether a stream is active — only whether a tool is
waiting on user input. For most coordination needs, prefer `waitUntilStable()`.

#### Resetting on workflow switch

Call `resetTurnState()` when the user switches context and the current stream
and any queued continuations are no longer relevant. It does three things:
increments the internal epoch (so queued continuations skip themselves), fires
the abort signal on the active stream, and clears any pending interaction
bookkeeping.

```typescript
async switchWorkflow(newWorkflowId: string) {
  this.resetTurnState();
  this.workflowId = newWorkflowId;
}
```

After `resetTurnState()`, the turn queue drains quickly — aborted turns finish
their cleanup and skipped continuations return immediately.

#### Overriding the clear handler

The SDK's built-in `CF_AGENT_CHAT_CLEAR` handler calls `resetTurnState()` and clears the default Sessions handle. If an `onMessage` override intercepts this frame and returns early, the built-in handler cannot stop the active stream or clear history.

Perform authorization or logging, then pass the frame to the original handler:

```typescript
import { MessageType } from "@cloudflare/ai-chat/types";

const _onMessage = this.onMessage.bind(this);
this.onMessage = async (connection, message) => {
  if (typeof message === "string") {
    const data = JSON.parse(message);
    if (data.type === MessageType.CF_AGENT_CHAT_CLEAR) {
      await this.authorizeClear(connection);
      console.log("clearing conversation");
    }
  }
  return _onMessage(connection, message);
};
```

Do not write directly to Sessions tables. Use `this.sessions.session().clearMessages()` when implementing a separate server-side history operation outside the chat protocol.

### Lifecycle Hooks

Override `onConnect` and `onClose` to add custom logic. Stream resumption and message sync are handled for you automatically — you do not need to call `super`:

```typescript
export class ChatAgent extends AIChatAgent {
  async onConnect(connection, ctx) {
    // Your custom logic (e.g., logging, auth checks)
    console.log("Client connected:", connection.id);
    // Stream resumption and message sync are handled automatically
  }

  async onClose(connection, code, reason, wasClean) {
    console.log("Client disconnected:", connection.id);
    // Connection cleanup is handled automatically
  }
}
```

The `destroy()` method cancels any pending chat requests and cleans up stream state. It is called automatically when the Durable Object is evicted, but you can call it manually if needed.

### Request Cancellation

When a user clicks "stop" in the chat UI, the client sends a `CF_AGENT_CHAT_REQUEST_CANCEL` message. The server propagates this to the `abortSignal` in `options`. While a tab waits for a tool continuation to start it has no request id for it yet, so it sends the message with `continuation: true` in place of `id`, and the server stops the continuation that connection waits on:

```typescript
async onChatMessage(_onFinish, options) {
  const result = streamText({
    model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    messages: await convertToModelMessages(this.messages),
    abortSignal: options?.abortSignal // Pass through for cancellation
  });

  return result.toUIMessageStreamResponse();
}
```

If you do not pass `abortSignal` to `streamText`, the LLM call will continue running in the background even after the user cancels. Always forward it when possible.

### Stream Recovery

When a Durable Object is evicted mid-stream (code update, inactivity timeout, resource limit), the LLM connection is severed permanently and the in-memory streaming state is lost. Durable recovery wraps every `AIChatAgent` and `Think` chat turn in a [`runFiber()`](./durable-execution.md), providing automatic `keepAlive` during streaming and a recovery hook on restart.

If the agent is evicted mid-stream, the fiber row survives in SQLite. On the next activation, the framework detects the interrupted fiber, reconstructs the partial response from buffered stream chunks, and calls `onChatRecovery`.

The same bounded recovery handles an `AIChatAgent` stream that fails while the agent stays up. If the response reader throws a platform transient error, such as `Network connection lost.`, the agent keeps the partial response and schedules a continuation instead of ending the turn with an error. If the error arrives before any response part, the agent re-runs the turn instead. The agent calls `onChatRecovery` first, so returning `{ continue: false }` ends the turn with the error. Each repeated transient error waits longer before the next attempt and counts against `maxAttempts`. A provider error that reaches the agent with its HTTP status (429, 408, 5xx or 529), or an in-stream error that says the provider is overloaded, is recovered the same way. Other reader errors still end the turn.

A provider error (a rate limit, a transient failure) thrown from `onChatMessage` itself ends the turn and is not tried again: the agent cannot know what your code had already done before it threw. Recovery applies to an error that fails the response's stream. A platform transient error thrown from `onChatMessage`, such as a lost network connection, is still tried again.

By default, `toUIMessageStreamResponse()` replaces a provider error with the text `An error occurred.`, so the agent cannot tell a rate limit from any other failure, and the turn ends. To have rate limits and provider outages recovered, let a provider's error fail the stream:

```ts
import { APICallError, RetryError } from "ai";

return result.toUIMessageStreamResponse({
  onError: (error) => {
    // A provider's HTTP error fails the stream; a tool error is still sent
    // as text, so the reply goes on.
    if (APICallError.isInstance(error) || RetryError.isInstance(error)) {
      throw error;
    }
    // An in-stream error (such as an overload) is a plain object: send it
    // as JSON, so the agent can still read it.
    if (error instanceof Error) return error.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
});
```

Durable recovery is always enabled. Use `chatRecovery` only to tune its budgets and terminal behavior.

#### Requests waiting behind an interrupted turn

A client request waits in the turn queue while an earlier turn finishes, and its new user message waits with it, off the transcript. The queue lives in memory, so the agent writes a small record for each accepted request: its request id, the user messages it holds, its client tools and body, and its `messageConcurrency` decision. The messages are stored when the request's turn starts. The record is deleted once the turn has started (from then on the turn's fiber is what recovery uses) or when the request ends without a turn.

If the isolate resets while requests wait, the next isolate recovers the interrupted turn first. The recovered turn never sees the waiting messages. Once no interrupted turn is waiting for recovery, the waiting requests run again in the order they arrived, each as its own turn under its own request id, and each stores its message when its turn starts. So a conversation where `U2` was sent while `A1` streamed ends `U1, A1, U2, A2`, as it would with no reset. A tab that connects or loads the transcript while they wait is shown the waiting messages, and a tab that reconnects gets the stream of that request, or its terminal frame, under the request id it sent.

The usual rules still apply after the reset:

- A stop by the request id, sent before or after the reset, ends the request `aborted` without calling the model.
- A clear deletes every record, so nothing that was waiting runs afterwards.
- A request a later one superseded under `"latest"`, `"merge"` or `"debounce"` stays superseded.
- A new request that arrives before the waiting ones have run queues behind them, and they all wait for the recovered reply.
- A waiting request is replayed however long it waited. One whose conversation gained a user message no waiting request holds (a release without these records ran in between and answered something newer) does not run: its message is stored after what is there, and it ends `skipped`. Only a clear discards a waiting message.

The same order holds with no reset. When a stall, a transient provider error or a dropped stream cuts a turn off, its recovery waits out a backoff and then continues the reply. A message sent during that wait is answered after the recovered reply, even when the recovered reply is cut off again and recovers once more. A stop during the wait ends the recovery, and what is queued behind it runs at once.

A `saveMessages()` or `continueLastTurn()` call that is waiting in the queue stores nothing until its turn starts, so a reset loses nothing of it. Its caller's promise rejects with the reset, and the caller decides whether to call again.

> **Assign `chatRecovery` as a class field or in the constructor — never in `onStart()`.** On every wake the SDK evaluates recovery budgets (and may seal an interrupted turn, firing `onExhausted`) _before_ your `onStart()` body runs. A config produced inside `onStart()` is therefore read as the built-in defaults at the moment recovery decides, so your `maxRecoveryWork` / `shouldKeepRecovering` / `onExhausted` silently never apply to the recovery that matters. The SDK logs a one-time warning if it detects `chatRecovery` being assigned during `onStart()`.

#### `onChatRecovery`

Override to implement provider-specific recovery. The default behavior persists the partial response and continues the reply.

A recovery is another attempt of the same turn. It keeps the turn's request id, and the request ends once: a tab gets one final `done` frame for it, when the recovered reply is complete or recovery has given up. Recovery does not call `continueLastTurn()` or `waitUntilStable()`, so overriding those does not change or observe a recovery. `onChatRecovery` is the place to do that: return `{ continue: false }` to stop, or `{ persist: false }` to drop the partial response and answer again.

```typescript
export class ChatAgent extends AIChatAgent {
  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    // Inspect what was generated before eviction
    console.log(`Recovered ${ctx.partialText.length} chars of partial text`);

    // Default: persist partial + schedule continuation
    return {};
  }
}
```

**`ChatRecoveryContext`:**

| Field             | Type                                   | Description                                                                              |
| ----------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `incidentId`      | `string`                               | Stable ID for this recovery incident                                                     |
| `attempt`         | `number`                               | Current attempt number for this incident, starting at 1                                  |
| `maxAttempts`     | `number`                               | Configured attempt cap before terminal exhaustion                                        |
| `recoveryKind`    | `"retry" \| "continue"`                | Whether recovery will retry an unanswered user turn or continue a partial assistant turn |
| `streamId`        | `string`                               | ID of the interrupted stream                                                             |
| `requestId`       | `string`                               | ID of the original chat request                                                          |
| `partialText`     | `string`                               | Text generated before eviction                                                           |
| `partialParts`    | `MessagePart[]`                        | Message parts (text, reasoning, tool calls) generated before eviction                    |
| `recoveryData`    | `unknown \| null`                      | Data from `this.stash()` — entirely user-controlled                                      |
| `messages`        | `ChatMessage[]`                        | Full conversation history                                                                |
| `lastBody`        | `Record<string, unknown> \| undefined` | The original request body                                                                |
| `lastClientTools` | `ClientToolSchema[] \| undefined`      | Client tool schemas from the original request                                            |
| `createdAt`       | `number`                               | Epoch milliseconds when the underlying fiber started                                     |

**`ChatRecoveryOptions`:**

| Field      | Default | Description                                        |
| ---------- | ------- | -------------------------------------------------- |
| `persist`  | `true`  | Save the partial response as an assistant message  |
| `continue` | `true`  | Continue the reply, as another attempt of the turn |

Common return values:

- `{}` — persist partial + auto-continue (default, works with providers that support assistant prefill)
- `{ continue: false }` — persist partial but do not auto-continue (handle continuation yourself)
- `{ persist: false, continue: false }` — do not persist the unsettled remainder and handle everything yourself (e.g., retrieve a completed response from the provider)

Settled work is never dropped: `persist: false` only suppresses persistence of a partial that has nothing settled to lose. A partial that already carries settled tool results (completed, often non-idempotent work) is persisted regardless, so an app cannot accidentally discard completed tool calls — and never needs `{ persist: true }` just to stay safe.

When recovery happens before any stream chunks were written, there is no partial assistant message to continue. If the latest persisted message is still the unanswered user message from the interrupted turn, the framework retries that turn automatically unless `continue` is `false`.

#### Controlling automatic continuation

Durable bookkeeping stays enabled even when automatic continuation is not appropriate:

- **Retries or side effects are unsafe:** override `onChatRecovery()` and return `{ continue: false }`. Persist idempotency keys or completion records before external side effects so a recovered turn can tell whether work already happened.
- **Cancellation must survive eviction:** an `AbortSignal` only cancels the current in-memory turn. Also persist cancellation intent in agent state or SQL, read it in `onChatRecovery()`, and return `{ continue: false }` when cancellation was requested.
- **Cost must be bounded:** set `maxAttempts`, `noProgressTimeoutMs`, `maxRecoveryWork`, and `maxInterruptedAttempts`. Use `shouldKeepRecovering` with durable spend data to stop later attempts. The predicate is not bound to the agent instance, so read spend from a store keyed by `ctx.recoveryRootRequestId`.
- **A provider can resume without a new model call:** use `this.stash()` to save its response ID, retrieve that response in `onChatRecovery()`, and return `{ persist: false, continue: false }`.

`chatRecovery` can be configured with budgets and terminal behavior:

```typescript
override chatRecovery = {
  maxAttempts: 10,
  terminalMessage: "The assistant was interrupted and could not recover.",
  // Primary stuck-turn bound. Resets on every progress-bearing attempt, so a
  // turn that keeps producing content survives unbounded interruption.
  noProgressTimeoutMs: 5 * 60 * 1000,
  // Runaway-loop guard, one unit per ten stored stream chunks. Defaults to a
  // finite backstop (10000). Set a different value to tune when a turn that
  // keeps emitting content but never converges is sealed.
  maxRecoveryWork: 2000,
  // How many of one turn's attempts may die before recovery gives up, for
  // example to a memory-limit reset on every run. Defaults to 5, counting
  // the original turn.
  maxInterruptedAttempts: 5,
  // Caller policy consulted from the second recovery attempt onward. Return
  // false to stop recovery. This is where you enforce a token/cost budget.
  // Note: this is called as `config.shouldKeepRecovering(ctx)`, so it is not
  // bound to the agent instance — track spend in your own store keyed by the
  // incident.
  async shouldKeepRecovering(ctx) {
    return (await getSpendForTurn(ctx.recoveryRootRequestId)) < MAX_SPEND;
  },
  async onExhausted(ctx) {
    console.warn("Chat recovery exhausted", ctx.incidentId, ctx.reason);
  }
};
```

**`chatRecovery` configuration:**

| Field                    | Default           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxAttempts`            | `10`              | Attempt cap before terminal exhaustion. Resets on forward progress, so it catches a tight no-progress alarm loop, not a healthy long turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `stableTimeoutMs`        | —                 | Deprecated, with no effect. A recovered turn is the next attempt of its own run, which does not wait for a stable chat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `terminalMessage`        | generic message   | The message shown to the user when recovery is given up on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `noProgressTimeoutMs`    | `300_000` (5 min) | Primary stuck-turn bound: how long an incident may go without forward progress before it is sealed (`no_progress_timeout`). **Resets on every progress-bearing attempt**, so a turn that keeps producing content survives unbounded interruption.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `maxRecoveryWork`        | `10000`           | Runaway-loop guard. Maximum recovery work since the incident began before a still-progressing turn is sealed (`work_budget_exceeded`), counted in units of ten stored stream chunks (see [Recovery work units](#recovery-work-units)). A generous finite backstop so an agent that keeps emitting a little content but never converges (for example an isolate that runs out of memory mid-stream on every recovery) cannot loop forever. Work only accrues from the first interruption until the turn completes. Set a higher value, or `Infinity`, for a very long agentic turn that legitimately needs more.                                                                                                                                                                                                                                                    |
| `maxInterruptedAttempts` | `5`               | How many of one turn's attempts may be interrupted before recovery gives up (`interrupted_attempts_exceeded`). An attempt is interrupted when its isolate dies before it finishes: a Durable Object memory-limit reset, a deploy, or any other reset. The original turn counts, so the default runs the model at most five times for a turn that dies every time. The count is taken when the next isolate picks the turn up, before it re-runs anything, because an isolate killed by a memory-limit reset cannot record anything. Progress never resets it. A memory-limit reset and a deploy look the same from the next isolate, so a turn interrupted by five deploys in a row is also sealed. Values below `1` are read as `1`; `Infinity` disables the bound. Replaces `maxOomRetries`, which is still read as `maxInterruptedAttempts: maxOomRetries + 1`. |
| `shouldKeepRecovering`   | —                 | Caller policy consulted from the second recovery attempt onward (never on the first detection, never once a hard bound has sealed the incident). Return `false` to stop recovery. The hook point for a token/cost budget — `ctx.work` is a coarse count of stored chunks, not tokens, so track real spend yourself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `onExhausted`            | —                 | Called once when recovery is given up on, before the terminal message is delivered. Inspect `ctx.reason` for why.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**`ChatRecoveryProgressContext`** (the `ctx` passed to `shouldKeepRecovering`):

| Field                   | Type                    | Description                                                                                                    |
| ----------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `incidentId`            | `string`                | Stable ID for this recovery incident.                                                                          |
| `requestId`             | `string`                | Request ID for the current continuation (changes per chained continuation).                                    |
| `recoveryRootRequestId` | `string`                | Stable ID for the whole continuation chain — the right key for per-incident budget tracking.                   |
| `attempt`               | `number`                | Attempt number for this incident (2 or greater when this hook runs).                                           |
| `maxAttempts`           | `number`                | Configured attempt cap.                                                                                        |
| `recoveryKind`          | `"retry" \| "continue"` | Whether recovery retries an unanswered user turn or continues a partial assistant turn.                        |
| `work`                  | `number`                | Monotonic count of work units (ten stored stream chunks each) produced since the incident opened (not tokens). |
| `ageMs`                 | `number`                | Wall-clock ms since the incident's first interruption.                                                         |

A progressing turn survives repeated interruption (for example a dense deploy window) as long as it keeps making forward progress, stays under the `maxRecoveryWork` backstop, and fewer than `maxInterruptedAttempts` of its attempts die. Recovery is sealed only by one of these `ctx.reason` values:

- `no_progress_timeout` — no forward progress within the no-progress window (a stuck turn).
- `max_attempts_exceeded` — the attempt cap was spent on a tight no-progress alarm loop.
- `work_budget_exceeded` — the turn kept producing content but exceeded `maxRecoveryWork` (a runaway loop).
- `interrupted_attempts_exceeded` — the turn's attempts kept dying before they finished (for example a memory-limit reset on every run) until `maxInterruptedAttempts` of them had been interrupted.
- `out_of_memory` — the alarm memory-limit circuit breaker sealed the recovery after repeated memory-limit resets.
- `recovery_aborted` — your `shouldKeepRecovering` hook returned `false`.
- `stable_timeout` — recovery attempts kept timing out waiting for stable state until the budget drained (extreme churn).

> `maxRecoveryWork` defaults to a generous finite backstop (`10000`) rather than no cap, so a runaway turn cannot loop forever out of the box. The default is far above what a healthy interrupted turn produces; if you lower it, pick a cap well above a healthy turn's output, and for a precise budget prefer `shouldKeepRecovering` with real token/cost accounting. A very long agentic turn that legitimately produces a large amount of content under heavy interruption can raise the cap or set it to `Infinity` to restore fully-unbounded recovery.

#### Recovery work units

`maxRecoveryWork` and `ctx.work` count **stored stream chunks**, not tokens or messages. One unit is one of:

- ten chunks stored in a turn's stream log (rounded up per stream), whatever their type;
- an explicit progress credit for output forwarded from a sub-agent.

A stream written by a release before this one counts one unit per stored segment of up to ten chunks, as it did then. Earlier releases also counted each tool call and tool result as a unit of its own; a turn with many short tool calls now counts fewer units.

The unit is only meaningful relative to another `ctx.work` reading, so to choose a cap, log `ctx.work` from `shouldKeepRecovering` for a healthy interrupted turn and set `maxRecoveryWork` well above it.

> **Upgrading an explicit `maxRecoveryWork`?** Releases before `agents@0.23.0` (`@cloudflare/ai-chat@0.12.0`, `@cloudflare/think@0.18.0`) counted "credited chunks" (one per tool call, one per text or reasoning segment start, and one per five seconds of streamed deltas), and the default was `1000`. The unit changed to durable segments and the default moved to `10000`. An explicit value is not recalibrated automatically, and there is no fixed conversion factor between the two units: a delta-heavy turn produces far more segments than it used to produce credits, while a turn dominated by tool calls changes much less. Measure `ctx.work` for your own turns before carrying an old value forward.

> **Out-of-memory crash loops.** A turn that exceeds the Durable Object's 128 MB limit on every run is bounded by `maxInterruptedAttempts`: each run that dies is counted when the next isolate picks the turn up, before it re-runs anything, and the fifth seals the turn with `interrupted_attempts_exceeded`. The isolate that hit the limit cannot record anything itself, because every storage call after the reset fails. The alarm boundary also catches memory-limit resets so the platform does not retry the alarm in a tight loop, and emits an `alarm:memory_limit_reset` observability event. Its strike counter (`maxAlarmMemoryLimitStrikes`, a base `Agent` static option, default `3`) only advances while storage still accepts writes, for example when the reset came from another isolate such as D1. None of this shrinks the working set: a turn whose context no longer fits in 128 MB needs a smaller transcript or fewer or smaller tool results.

#### Turns waiting on a human are not sealed

A turn parked on a pending **client** interaction — a tool part in `input-available` state for a client-side tool (one with no server `execute`, whose result the client replays), or a part in `approval-requested` state — is _waiting on the human_, not stuck. While such an interaction is pending, the turn is exempt from every recovery budget: the no-progress window, attempt cap, `maxRecoveryWork`, and `shouldKeepRecovering` are all suspended, so a slow human (for example, a user who takes minutes to answer a confirmation prompt that was interrupted by a deploy) never trips a seal. Instead of rescheduling or exhausting, recovery **parks** the incident (status `skipped`, reason `awaiting_client_interaction`) and clears the live "recovering…" indicator; the client's eventual reconnect-and-replay resumes the turn through the normal continuation path. A client that never returns is reclaimed by the incident TTL sweep and Durable Object idle eviction.

This exemption is intentionally **client-only**. A server tool whose `execute()` died with the evicted isolate is a genuine orphan — nothing will ever resolve it — so server-tool interruptions are not exempt and recover normally through the transcript-repair pass.

Monitor recovery through observability:

```ts
import { subscribe } from "agents/observability";

const unsubscribe = subscribe("chat", (event) => {
  if (event.type === "chat:recovery:exhausted") {
    console.error("Chat recovery exhausted", event.payload);
  }
});
```

#### Recovering status on the client

While a turn is being recovered, the agent broadcasts a `cf_agent_chat_recovering` status frame so clients can show a "recovering…" indicator instead of looking frozen. It is set when a recovery continuation is scheduled and cleared on every terminal outcome (so the indicator never spins forever). `@cloudflare/think` also replays it on connect, so a client that joins mid-recovery still learns the turn is working. Consume it via `useAgentChat`'s `isRecovering` flag (see [Client API](#useagentchat)). The signal is purely advisory and backward-compatible — clients that do not understand it ignore it.

> `@cloudflare/ai-chat` broadcasts the live signal but does not yet replay it on connect (a client connecting mid-recovery will not be re-told until it reconnects to an active stream).

Transcript repairs — healing orphaned tool calls (preserving them as errored results rather than deleting them, so the record survives and the model does not silently re-run the tool) and normalizing malformed/stringified or missing tool inputs before a provider call — are emitted on the `transcript` channel as `chat:transcript:repaired`. The event is emitted for the repair before a turn and when recovery settles the reply it is about to continue. `removedReasoningParts` counts reasoning removed from the end of a reply.

#### Guarding against stale recoveries

After a long outage (an eviction combined with a slow reactivation, or a tool/container that became unreachable mid-stream), auto-continuing can replay a turn the user has already moved on from — or worse, kick off a continuation that keeps failing in the same way and occupies the turn queue while new messages pile up behind it.

Use `ctx.createdAt` to suppress continuation for turns that have been orphaned too long:

```typescript
override async onChatRecovery(
  ctx: ChatRecoveryContext
): Promise<ChatRecoveryOptions> {
  const ageMs = Date.now() - ctx.createdAt;
  if (ageMs > 2 * 60 * 1000) {
    // Persist whatever was already streamed so the user sees it, but do not
    // spawn a fresh inference against a potentially broken tool state.
    return { continue: false };
  }
  return {};
}
```

For loop protection (suppressing continuation after N recoveries of the same turn), pair this with a small per-assistant-message counter that `onChatResponse` clears on successful completion. The counter lives entirely in your agent — no framework support required:

```typescript
override async onChatRecovery(
  ctx: ChatRecoveryContext
): Promise<ChatRecoveryOptions> {
  const target = ctx.messages.filter((m) => m.role === "assistant").at(-1);
  if (!target) return {};

  const row = this.sql<{ count: number }>`
    SELECT count FROM my_recoveries WHERE assistant_id = ${target.id}
  `;
  const count = (row[0]?.count ?? 0) + 1;
  this.sql`
    INSERT INTO my_recoveries (assistant_id, count, last_at)
    VALUES (${target.id}, ${count}, ${Date.now()})
    ON CONFLICT(assistant_id) DO UPDATE SET count = excluded.count, last_at = excluded.last_at
  `;
  if (count >= 2) return { continue: false };
  return {};
}

override async onChatResponse(result: ChatResponseResult): Promise<void> {
  if (result.status === "completed") {
    this.sql`DELETE FROM my_recoveries WHERE assistant_id = ${result.message.id}`;
  }
}
```

#### `continueLastTurn`

Appends to the last assistant message by re-calling `onChatMessage` with the saved request body. The response is streamed as a continuation — appended to the existing assistant message, not a new one. No synthetic user message is created.

When the message was cut off in the middle of a text or reasoning part, that part is closed as it is. The continuation's reasoning and text are added as new parts after it, in the order the model writes them, and a connected client receives `text-start` for the new text part. `Think` does the same.

```typescript
protected continueLastTurn(
  body?: Record<string, unknown>,
  options?: SaveMessagesOptions
): Promise<SaveMessagesResult>;
```

The optional `options.signal` accepts an external `AbortSignal` for cancellation, matching the `saveMessages` contract.

Called automatically by the default recovery path. Can also be called manually from scheduled callbacks or other entry points. The optional `body` parameter merges with the saved `_lastBody`.

When the call is skipped, `status` is `"skipped"` and `reason` says why: `"nothing-to-continue"` (no assistant message), `"cleared"` (the chat was cleared), or `"awaiting-client"` (the reply still waits on a client for a tool result or an approval). A skipped call changes nothing. See [When the user moves on without answering](./client-tools-continuation.md#when-the-user-moves-on-without-answering).

#### Stashing recovery data

Use `this.stash()` inside `onChatMessage` to persist provider-specific data for recovery. The stash is stored in the fiber's SQLite row, separate from agent state, and available as `ctx.recoveryData` in `onChatRecovery`.

```typescript
async onChatMessage(_onFinish, options) {
  const result = streamText({
    model: openai("gpt-5.4"),
    messages: await convertToModelMessages(this.messages),
    providerOptions: { openai: { store: true } },
    includeRawChunks: true,
    onChunk: ({ chunk }) => {
      if (chunk.type === "raw") {
        const raw = chunk.rawValue as { type?: string; response?: { id?: string } };
        if (raw?.type === "response.created" && raw.response?.id) {
          this.stash({ responseId: raw.response.id });
        }
      }
    }
  });
  return result.toUIMessageStreamResponse();
}
```

#### Recovery strategies by provider

The right strategy depends on whether the provider supports assistant prefill and whether the response continues server-side after disconnection:

| Provider               | Strategy                                                     | Token cost |
| ---------------------- | ------------------------------------------------------------ | ---------- |
| Workers AI             | `continueLastTurn()` — model continues via assistant prefill | Low        |
| OpenAI (Responses API) | Retrieve completed response by ID — zero wasted tokens       | Zero       |
| Anthropic              | Persist partial, send a synthetic user message to continue   | Medium     |

How well a cut-off reply continues depends on the model: when measured, `claude-sonnet-5-5`, `gpt-6.2-astra`, and on Workers AI `@cf/zai-org/glm-5.3`, `@cf/deepseek-ai/deepseek-v4.1-flash-1017` and `@cf/thinkingmachines/inkling-2-small` continued cleanly, while `@cf/qwen/qwen3.8-27b` often stopped early, returned an empty continuation, or started the reply again.

For how chat recovery fits into the broader long-running agents story, see [Long-Running Agents: Recovering interrupted LLM streams](./long-running-agents.md#recovering-interrupted-llm-streams).

## Client API

### `useAgentChat`

React hook that connects to an `AIChatAgent` over WebSocket. Wraps the AI SDK's `useChat` with a native WebSocket transport.

```tsx
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";

function Chat() {
  const agent = useAgent({ agent: "ChatAgent" });
  const {
    messages,
    sendMessage,
    clearHistory,
    addToolOutput,
    addToolApprovalResponse,
    setMessages,
    status,
    isServerStreaming,
    isStreaming,
    isRecovering
  } = useAgentChat({ agent });

  // ...
}
```

### Options

| Option                        | Type                                            | Default  | Description                                                                                                                                                                        |
| ----------------------------- | ----------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                       | `ReturnType<typeof useAgent>`                   | Required | Agent connection from `useAgent`                                                                                                                                                   |
| `onToolCall`                  | `({ toolCall, addToolOutput }) => void`         | —        | Handle client-side tool execution                                                                                                                                                  |
| `onTurnEnd`                   | `(event: ChatTurnEndEvent) => void`             | —        | Called once for each chat request that ends, with its `messageIds` and `outcome`. See [Settle sends when a turn ends](#settle-sends-when-a-turn-ends)                              |
| `autoContinueAfterToolResult` | `boolean`                                       | `true`   | Auto-continue conversation after client tool results and approvals                                                                                                                 |
| `resume`                      | `boolean`                                       | `true`   | Enable automatic stream resumption on reconnect                                                                                                                                    |
| `cancelOnClientAbort`         | `boolean`                                       | `false`  | Cancel the server turn when generic client stream abort/cleanup occurs. Explicit `stop()` always cancels the server turn                                                           |
| `body`                        | `object \| () => object`                        | —        | Custom data sent with every request                                                                                                                                                |
| `prepareSendMessagesRequest`  | `(options) => { body?, headers? }`              | —        | Advanced per-request customization                                                                                                                                                 |
| `tools`                       | `Record<string, AITool>`                        | —        | Dynamic client-defined tools for SDK/platform use cases. Schemas are sent to the server automatically                                                                              |
| `getInitialMessages`          | `(options) => Promise<ChatMessage[]>` or `null` | —        | Custom initial message loader. Set to `null` to skip the HTTP fetch entirely (useful when providing `messages` directly)                                                           |
| `syncMessagesToServer`        | `boolean`                                       | `true`   | When `true`, `setMessages` pushes the transcript to the server. Set to `false` for hosts with server-authoritative transcript storage so `setMessages` updates the local view only |

### Return Values

| Property                  | Type                               | Description                                                                                                                                                                                                                                   |
| ------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messages`                | `ChatMessage[]`                    | Current conversation messages                                                                                                                                                                                                                 |
| `sendMessage`             | `(message) => void`                | Send a message                                                                                                                                                                                                                                |
| `clearHistory`            | `() => void`                       | Clear conversation (client and server)                                                                                                                                                                                                        |
| `addToolOutput`           | `({ toolCallId, output }) => void` | Provide output for a client-side tool                                                                                                                                                                                                         |
| `addToolApprovalResponse` | `({ id, approved }) => void`       | Approve or reject a tool requiring approval                                                                                                                                                                                                   |
| `setMessages`             | `(messages \| updater) => void`    | Set messages directly (syncs to server)                                                                                                                                                                                                       |
| `status`                  | `string`                           | `"idle"`, `"submitted"`, `"streaming"`, or `"error"`                                                                                                                                                                                          |
| `isServerStreaming`       | `boolean`                          | `true` when a server-initiated stream is active (e.g. from `saveMessages`)                                                                                                                                                                    |
| `isStreaming`             | `boolean`                          | `true` when any stream is active (client or server-initiated)                                                                                                                                                                                 |
| `isRecovering`            | `boolean`                          | `true` while a durable turn is being recovered (interrupted and resuming). Distinct from `isStreaming` — a recovering turn is not producing tokens yet. Render a "recovering…" hint; most UIs treat `isStreaming \|\| isRecovering` as "busy" |

### Settle sends when a turn ends

An application that renders a send as pending before the server answers needs
to know when that exact send is finished. `onTurnEnd` is called once for each
chat request that ends, with the ids of the user messages it carried and how it
ended:

```tsx
const chat = useAgentChat({
  agent,
  onTurnEnd: ({ messageIds, outcome, error }) => {
    if (!messageIds) return;
    for (const id of messageIds) {
      settlePendingSend(id, outcome, error);
    }
  }
});
```

The event has these fields:

- `requestId`: the transport id of the request.
- `messageIds`: the ids of the user messages the request ended with. These are
  the ids the client minted when it sent them. Absent when the request did not
  end with a user message.
- `outcome`: `"completed"`, `"error"`, `"aborted"` (cancelled while it ran), or
  `"skipped"` (it never ran, because a newer send superseded it or the
  `messageConcurrency` policy dropped it).
- `error`: the error message, when `outcome` is `"error"`.
- `replay`: `true` when the outcome was replayed on reconnect rather than seen
  live.

`onTurnEnd` also fires for requests from other tabs and for outcomes replayed
after a reconnect, so match `messageIds` against the sends this client is
tracking. It does not fire when recovery continues a turn under a new request;
the new request reports the same `messageIds` when it ends.

A message id can appear in more than one event. With the `latest` or `merge`
policies, a skipped send can still be answered by the turn that superseded it,
which lists that id again. Treat the last event for an id as its outcome.

## Tools

`AIChatAgent` supports three tool patterns, all using the AI SDK's `tool()` function:

| Pattern     | Where it runs                | When to use                                   |
| ----------- | ---------------------------- | --------------------------------------------- |
| Server-side | Server (automatic)           | API calls, database queries, computations     |
| Client-side | Browser (via `onToolCall`)   | Geolocation, clipboard, camera, local storage |
| Approval    | Server (after user approval) | Payments, deletions, external actions         |

### Server-Side Tools

Tools with an `execute` function run automatically on the server:

```typescript
import { streamText, convertToModelMessages, tool, stepCountIs } from "ai";
import { z } from "zod";

async onChatMessage() {
  const workersai = createWorkersAI({ binding: this.env.AI });

  const result = streamText({
    model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    messages: await convertToModelMessages(this.messages),
    tools: {
      getWeather: tool({
        description: "Get weather for a city",
        inputSchema: z.object({ city: z.string() }),
        execute: async ({ city }) => {
          const data = await fetchWeather(city);
          return { temperature: data.temp, condition: data.condition };
        }
      })
    },
    stopWhen: stepCountIs(5)
  });

  return result.toUIMessageStreamResponse();
}
```

The `inputSchema` accepts the AI SDK's flexible schema format, so you are not limited to Zod. You can also use Valibot, a Standard JSON Schema-compatible schema, or a raw JSON Schema wrapped with `jsonSchema()` from `ai`. See [Use Valibot or another schema library](./agent-tools.md#use-valibot-or-another-schema-library) for details.

### Client-Side Tools

Define a tool on the server without `execute`, then handle it on the client with `onToolCall`. Use this for tools that need browser APIs:

**Server:**

```typescript
tools: {
  getLocation: tool({
    description: "Get the user's location from the browser",
    inputSchema: z.object({})
    // No execute — the client handles it
  });
}
```

**Client:**

```tsx
const { messages, sendMessage } = useAgentChat({
  agent,
  onToolCall: async ({ toolCall, addToolOutput }) => {
    if (toolCall.toolName === "getLocation") {
      const pos = await new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject)
      );
      addToolOutput({
        toolCallId: toolCall.toolCallId,
        output: { lat: pos.coords.latitude, lng: pos.coords.longitude }
      });
    }
  }
});
```

When the LLM invokes `getLocation`, the stream pauses. The `onToolCall` callback fires, your code provides the output, and the conversation continues.

`onToolCall` fires once the response stream ends, for each tool call that is still waiting for a result. A server tool runs and resolves in the same stream, so it never reaches `onToolCall`.

### Dynamic Client Tools (SDK/Platform Pattern)

For SDKs and platforms where tools are defined dynamically by the embedding application at runtime, use the `tools` option on `useAgentChat` and `createToolsFromClientSchemas()` on the server:

**Server:**

```typescript
import { createToolsFromClientSchemas } from "@cloudflare/ai-chat";

async onChatMessage(_onFinish, options) {
  const result = streamText({
    model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    messages: await convertToModelMessages(this.messages),
    tools: createToolsFromClientSchemas(options?.clientTools)
  });
  return result.toUIMessageStreamResponse();
}
```

**Client:**

```tsx
import { useAgentChat, type AITool } from "@cloudflare/ai-chat/react";

const tools: Record<string, AITool> = {
  getPageTitle: {
    description: "Get the current page title",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ title: document.title })
  }
};

const { messages, sendMessage } = useAgentChat({
  agent,
  tools,
  onToolCall: async ({ toolCall, addToolOutput }) => {
    const tool = tools[toolCall.toolName];
    if (tool?.execute) {
      const output = await tool.execute(toolCall.input);
      addToolOutput({ toolCallId: toolCall.toolCallId, output });
    }
  }
});
```

For most apps, server-side tools with `tool()` and `onToolCall` are simpler and provide full Zod type safety. Use dynamic client tools when the server does not know the tool surface at deploy time.

### Tool Approval (Human-in-the-Loop)

Use `needsApproval` for tools that require user confirmation before executing:

**Server:**

```typescript
tools: {
  processPayment: tool({
    description: "Process a payment",
    inputSchema: z.object({
      amount: z.number(),
      recipient: z.string()
    }),
    needsApproval: async ({ amount }) => amount > 100,
    execute: async ({ amount, recipient }) => charge(amount, recipient)
  });
}
```

**Client:**

```tsx
import { isToolUIPart, getToolName } from "ai";

const { messages, addToolApprovalResponse } = useAgentChat({ agent });

// Render pending approvals from message parts
{
  messages.map((msg) =>
    msg.parts
      .filter(
        (part) =>
          isToolUIPart(part) &&
          "approval" in part &&
          part.state === "approval-requested"
      )
      .map((part) => (
        <div key={part.toolCallId}>
          <p>Approve {getToolName(part)}?</p>
          <button
            onClick={() =>
              addToolApprovalResponse({
                id: part.approval?.id,
                approved: true
              })
            }
          >
            Approve
          </button>
          <button
            onClick={() =>
              addToolApprovalResponse({
                id: part.approval?.id,
                approved: false
              })
            }
          >
            Reject
          </button>
        </div>
      ))
  );
}
```

When denied, the tool part transitions to `output-denied`. You can also use `addToolOutput` with `state: "output-error"` for custom denial messages — see [Human in the Loop](./human-in-the-loop.md) for details.

## Custom Request Data

Include custom data with every chat request using the `body` option:

```tsx
const { messages, sendMessage } = useAgentChat({
  agent,
  body: {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userId: currentUser.id
  }
});
```

For dynamic values, use a function:

```tsx
body: () => ({
  token: getAuthToken(),
  timestamp: Date.now()
});
```

Access these fields on the server:

```typescript
async onChatMessage(_onFinish, options) {
  const { timezone, userId } = options?.body ?? {};
  // ...
}
```

For advanced per-request customization (custom headers, different body per request), use `prepareSendMessagesRequest`:

```tsx
const { messages, sendMessage } = useAgentChat({
  agent,
  prepareSendMessagesRequest: async ({ messages, trigger }) => ({
    headers: { Authorization: `Bearer ${await getToken()}` },
    body: { requestedAt: Date.now() }
  })
});
```

## Data Parts

Data parts let you attach typed JSON to messages alongside text — progress indicators, source citations, token usage, or any structured data your UI needs.

### Writing Data Parts (Server)

Use `createUIMessageStream` with `writer.write()` to send data parts from the server:

```ts
import {
  streamText,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse
} from "ai";

export class ChatAgent extends AIChatAgent {
  async onChatMessage() {
    const workersai = createWorkersAI({ binding: this.env.AI });

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const result = streamText({
          model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
          messages: await convertToModelMessages(this.messages)
        });

        // Merge the LLM stream
        writer.merge(result.toUIMessageStream());

        // Write a data part — persisted to message.parts
        writer.write({
          type: "data-sources",
          id: "src-1",
          data: { query: "agents", status: "searching", results: [] }
        });

        // Later: update the same part in-place (same type + id)
        writer.write({
          type: "data-sources",
          id: "src-1",
          data: {
            query: "agents",
            status: "found",
            results: ["Agents SDK docs", "Durable Objects guide"]
          }
        });
      }
    });

    return createUIMessageStreamResponse({ stream });
  }
}
```

### Three Patterns

| Pattern            | How                                              | Persisted? | Use case                              |
| ------------------ | ------------------------------------------------ | ---------- | ------------------------------------- |
| **Reconciliation** | Same `type` + `id` → updates in-place            | Yes        | Progressive state (searching → found) |
| **Append**         | No `id`, or different `id` → appends             | Yes        | Log entries, multiple citations       |
| **Transient**      | `transient: true` → not added to `message.parts` | No         | Ephemeral status (thinking indicator) |

Transient parts are broadcast to connected clients in real time but excluded from SQLite persistence and `message.parts`. Use the `onData` callback to consume them.

### Reading Data Parts (Client)

Non-transient data parts appear in `message.parts`. Use the `UIMessage` generic to type them:

```ts
import { useAgentChat } from "@cloudflare/ai-chat/react";
import type { UIMessage } from "ai";

type ChatMessage = UIMessage<
  unknown,
  {
    sources: { query: string; status: string; results: string[] };
    usage: { model: string; inputTokens: number; outputTokens: number };
  }
>;

const { messages } = useAgentChat<unknown, ChatMessage>({ agent });

// Typed access — no casts needed
for (const msg of messages) {
  for (const part of msg.parts) {
    if (part.type === "data-sources") {
      console.log(part.data.results); // string[]
    }
  }
}
```

### Transient Parts with `onData`

Transient data parts are not in `message.parts`. Use the `onData` callback instead:

```ts
const [thinking, setThinking] = useState(false);

const { messages } = useAgentChat<unknown, ChatMessage>({
  agent,
  onData(part) {
    if (part.type === "data-thinking") {
      setThinking(true);
    }
  }
});
```

On the server, write transient parts with `transient: true`:

```ts
writer.write({
  transient: true,
  type: "data-thinking",
  data: {
    model: "deepseek-v4.1-flash-1017",
    startedAt: new Date().toISOString()
  }
});
```

`onData` fires on all code paths — new messages, stream resumption, and cross-tab broadcasts.

## Resumable Streaming

Streams automatically resume when a client disconnects and reconnects. No configuration is needed — it works out of the box.

When streaming is active:

1. All chunks are buffered in SQLite as they are generated
2. If the client disconnects, the server continues streaming and buffering
3. When the client reconnects, it receives all buffered chunks and resumes live streaming

Generic client stream abort/cleanup stays local to the browser by default, so the server turn keeps running and can be resumed later. An explicit `stop()` still sends server cancellation:

```tsx
const { messages, stop } = useAgentChat({ agent });
```

If your app intentionally wants client lifecycle to own server lifecycle, set `cancelOnClientAbort: true`.
This is useful for request-lifetime or token-saving flows; explicit `stop()` is
always server-side cancellation regardless of this option.

Disable resume with `resume: false`:

```tsx
const { messages } = useAgentChat({ agent, resume: false });
```

For more details, see [Resumable Streaming](./resumable-streaming.md).

## Storage Management

### Reconcile tool calls across transcript updates

When a client resubmits a transcript, `AIChatAgent` reconciles assistant messages
against server state before persisting them. This keeps tool results attached to
the right turn when a provider reuses a `toolCallId`.

Custom chat hosts that reconcile transcripts can use `reconcileMessages()` from
`agents/chat`. It matches messages against server rows one-to-one and checks the
tool name and input as well as the call ID. It replaces the older
`resolveToolMergeId()` helper, which is removed: its conversation-wide lookup
could match the wrong turn when call IDs repeat. `agents/chat` is internal
support for `@cloudflare/ai-chat` and `@cloudflare/think`, and its exports are
not kept between releases: a host that imports `reconcileMessages()` pins
`agents` to the version it was written against.

### Large messages

`AIChatAgent` stores messages through [Sessions](./sessions.md#row-budget). A message larger than one SQLite row (7.9 MB of serialized JSON) is split across rows and read back byte for byte, so a large tool output is kept whole. A single streamed chunk over 1.8 MB still reaches connected clients live but is left out of stream replay, so a client that reconnects mid-stream gets the finished message instead of that chunk.

### `sanitizeMessageForPersistence`

Override this method to transform messages before they are written to SQLite. It runs after the built-in sanitization (OpenAI metadata stripping, Anthropic provider-executed tool payload truncation, empty reasoning part removal), so built-in cleanup is never bypassed.

The default implementation returns the message unchanged.

```typescript
import type { UIMessage } from "ai";

export class ChatAgent extends AIChatAgent {
  protected sanitizeMessageForPersistence(message: UIMessage): UIMessage {
    return {
      ...message,
      parts: message.parts.map((part) => {
        // Strip large tool outputs you do not need to persist
        if (
          "output" in part &&
          typeof part.output === "string" &&
          part.output.length > 2000
        ) {
          return { ...part, output: "[redacted — too large to store]" };
        }
        return part;
      })
    };
  }
}
```

Built-in sanitization already handles:

- **OpenAI** — strips ephemeral `itemId` and `reasoningEncryptedContent` from `providerMetadata`
- **Anthropic** — truncates large strings in `input`/`output` of provider-executed tool parts (code execution, text editor)
- **Reasoning** — removes empty reasoning parts left after metadata stripping

Use `sanitizeMessageForPersistence` for anything the built-in logic does not cover, such as redacting sensitive fields or trimming domain-specific tool outputs.

### Controlling LLM Context vs Storage

Storage (`maxPersistedMessages`) and LLM context are independent:

| Concern                         | Control                           | Scope       |
| ------------------------------- | --------------------------------- | ----------- |
| How many messages SQLite stores | `maxPersistedMessages`            | Persistence |
| What the model sees             | `pruneMessages()`                 | LLM context |
| Custom pre-persist transforms   | `sanitizeMessageForPersistence()` | Per-message |
| Row size limits                 | Automatic compaction              | Per-message |

```typescript
export class ChatAgent extends AIChatAgent {
  maxPersistedMessages = 200; // Storage limit

  async onChatMessage() {
    const result = streamText({
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      messages: pruneMessages({
        // LLM context limit
        messages: await convertToModelMessages(this.messages),
        reasoning: "before-last-message",
        toolCalls: "before-last-2-messages"
      })
    });

    return result.toUIMessageStreamResponse();
  }
}
```

## Using Different AI Providers

`AIChatAgent` works with any AI SDK-compatible provider. The server code determines which model to use — the client does not need to change.

### Workers AI (Cloudflare)

```typescript
import { createWorkersAI } from "workers-ai-provider";

const workersai = createWorkersAI({ binding: this.env.AI });
const result = streamText({
  model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
  messages: await convertToModelMessages(this.messages)
});
```

### OpenAI

```typescript
import { createOpenAI } from "@ai-sdk/openai";

const openai = createOpenAI({ apiKey: this.env.OPENAI_API_KEY });
const result = streamText({
  model: openai.chat("gpt-4o"),
  messages: await convertToModelMessages(this.messages)
});
```

### Anthropic

```typescript
import { createAnthropic } from "@ai-sdk/anthropic";

const anthropic = createAnthropic({ apiKey: this.env.ANTHROPIC_API_KEY });
const result = streamText({
  model: anthropic("claude-sonnet-4-20250514"),
  messages: await convertToModelMessages(this.messages)
});
```

## Advanced Patterns

Since `onChatMessage` gives you full control over the `streamText` call, you can use any AI SDK feature directly. The patterns below all work out of the box — no special `AIChatAgent` configuration is needed.

### Dynamic Model and Tool Control

Use [`prepareStep`](https://ai-sdk.dev/docs/agents/loop-control) to change the model, available tools, or system prompt between steps in a multi-step agent loop:

```typescript
import { streamText, convertToModelMessages, tool, stepCountIs } from "ai";
import { z } from "zod";

async onChatMessage() {
  const result = streamText({
    model: cheapModel, // Default model for simple steps
    messages: await convertToModelMessages(this.messages),
    tools: {
      search: searchTool,
      analyze: analyzeTool,
      summarize: summarizeTool
    },
    stopWhen: stepCountIs(10),
    prepareStep: async ({ stepNumber, messages }) => {
      // Phase 1: Search (steps 0-2)
      if (stepNumber <= 2) {
        return {
          activeTools: ["search"],
          toolChoice: "required" // Force tool use
        };
      }

      // Phase 2: Analyze with a stronger model (steps 3-5)
      if (stepNumber <= 5) {
        return {
          model: expensiveModel,
          activeTools: ["analyze"]
        };
      }

      // Phase 3: Summarize
      return { activeTools: ["summarize"] };
    }
  });

  return result.toUIMessageStreamResponse();
}
```

`prepareStep` runs before each step and can return overrides for `model`, `activeTools`, `toolChoice`, `system`, and `messages`. Use it to:

- **Switch models** — use a cheap model for simple steps, escalate for reasoning
- **Phase tools** — restrict which tools are available at each step
- **Manage context** — prune or transform messages to stay within token limits
- **Force tool calls** — use `toolChoice: { type: "tool", toolName: "search" }` to require a specific tool

### Language Model Middleware

Use [`wrapLanguageModel`](https://ai-sdk.dev/docs/ai-sdk-core/middleware) to add guardrails, RAG, caching, or logging without modifying your chat logic:

```typescript
import { streamText, convertToModelMessages, wrapLanguageModel } from "ai";
import type { LanguageModelV3Middleware } from "@ai-sdk/provider";

const guardrailMiddleware: LanguageModelV3Middleware = {
  wrapGenerate: async ({ doGenerate }) => {
    const { text, ...rest } = await doGenerate();
    // Filter PII or sensitive content from the response
    const cleaned = text?.replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED]");
    return { text: cleaned, ...rest };
  }
};

async onChatMessage() {
  const model = wrapLanguageModel({
    model: baseModel,
    middleware: [guardrailMiddleware]
  });

  const result = streamText({
    model,
    messages: await convertToModelMessages(this.messages)
  });

  return result.toUIMessageStreamResponse();
}
```

The AI SDK includes built-in middlewares:

- `extractReasoningMiddleware` — surface chain-of-thought from models like DeepSeek R1
- `defaultSettingsMiddleware` — apply default temperature, max tokens, etc.
- `simulateStreamingMiddleware` — add streaming to non-streaming models

Multiple middlewares compose in order: `middleware: [first, second]` applies as `first(second(model))`.

### Structured Output

Use [`generateObject`](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data) inside tools for structured data extraction:

```typescript
import {
  streamText, generateObject, convertToModelMessages, tool, stepCountIs
} from "ai";
import { z } from "zod";

async onChatMessage() {
  const result = streamText({
    model: myModel,
    messages: await convertToModelMessages(this.messages),
    tools: {
      extractContactInfo: tool({
        description: "Extract structured contact information from the conversation",
        inputSchema: z.object({
          text: z.string().describe("The text to extract contact info from")
        }),
        execute: async ({ text }) => {
          const { object } = await generateObject({
            model: myModel,
            schema: z.object({
              name: z.string(),
              email: z.string().email(),
              phone: z.string().optional()
            }),
            prompt: `Extract contact information from: ${text}`
          });
          return object;
        }
      })
    },
    stopWhen: stepCountIs(5)
  });

  return result.toUIMessageStreamResponse();
}
```

### Subagent Delegation

Tools can delegate work to focused sub-calls with their own context. Use [`ToolLoopAgent`](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent) to define a reusable agent, then call it from a tool's `execute`:

```typescript
import {
  ToolLoopAgent, streamText, convertToModelMessages, tool, stepCountIs
} from "ai";
import { z } from "zod";

// Define a reusable research agent with its own tools and instructions
const researchAgent = new ToolLoopAgent({
  model: researchModel,
  instructions: "You are a research assistant. Be thorough and cite sources.",
  tools: { webSearch: webSearchTool },
  stopWhen: stepCountIs(10)
});

async onChatMessage() {
  const result = streamText({
    model: orchestratorModel,
    messages: await convertToModelMessages(this.messages),
    tools: {
      deepResearch: tool({
        description: "Research a topic in depth",
        inputSchema: z.object({
          topic: z.string().describe("The topic to research")
        }),
        execute: async ({ topic }) => {
          const { text } = await researchAgent.generate({ prompt: topic });
          return { summary: text };
        }
      })
    },
    stopWhen: stepCountIs(5)
  });

  return result.toUIMessageStreamResponse();
}
```

The research agent runs in its own context — its token budget is separate from the orchestrator's. Only the summary goes back to the parent model.

`ToolLoopAgent` is best suited for subagents, not as a replacement for `streamText` in `onChatMessage` itself. The main `onChatMessage` benefits from direct access to `this.env`, `this.messages`, and `options.body` — things that a pre-configured `ToolLoopAgent` instance cannot reference.

#### Streaming progress with preliminary results

By default, a tool part appears as loading until `execute` returns. Use an async generator (`async function*`) to stream progress updates to the client while the tool is still working:

```typescript
deepResearch: tool({
  description: "Research a topic in depth",
  inputSchema: z.object({
    topic: z.string().describe("The topic to research")
  }),
  async *execute({ topic }) {
    // Preliminary result — the client sees "searching" immediately
    yield { status: "searching", topic, summary: undefined };

    const { text } = await researchAgent.generate({ prompt: topic });

    // Final result — sent to the model for its next step
    yield { status: "done", topic, summary: text };
  }
});
```

Each `yield` updates the tool part on the client in real-time (with `preliminary: true`). The last yielded value becomes the final output that the model sees. This is useful for long-running tools where you want to show status (searching, analyzing, summarizing) as the work progresses.

This pattern is useful when:

- A task requires exploring large amounts of information that would bloat the main context
- You want to show real-time progress for long-running tools
- You want to parallelize independent research (multiple tool calls run concurrently)
- You need different models or system prompts for different subtasks

For more, see the [AI SDK Agents docs](https://ai-sdk.dev/docs/agents/overview), [Subagents](https://ai-sdk.dev/docs/agents/subagents), and [Preliminary Tool Results](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling#preliminary-tool-results).

## Multi-Client Sync

When multiple clients connect to the same agent instance, messages are automatically broadcast to all connections. If one client sends a message, all other connected clients receive the updated message list.

```
Client A ──── sendMessage("Hello") ────▶ AIChatAgent
                                              │
                                        persist + stream
                                              │
Client A ◀── CF_AGENT_USE_CHAT_RESPONSE ──────┤
Client B ◀── CF_AGENT_CHAT_MESSAGES ──────────┘
```

The originating client receives the streaming response. All other clients receive the final messages via a `CF_AGENT_CHAT_MESSAGES` broadcast.

## API Reference

### Exports

| Import path                 | Exports                                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@cloudflare/ai-chat`       | `AIChatAgent`, `createToolsFromClientSchemas`, `ChatRecoveryContext`, `ChatRecoveryOptions`, `ChatRecoveryConfig`, `ChatRecoveryExhaustedContext`, `ResolvedChatRecoveryConfig` |
| `@cloudflare/ai-chat/react` | `useAgentChat`                                                                                                                                                                  |
| `@cloudflare/ai-chat/types` | `MessageType`, `OutgoingMessage`, `IncomingMessage`                                                                                                                             |

### WebSocket Protocol

The chat protocol uses typed JSON messages over WebSocket:

| Message                          | Direction       | Purpose                     |
| -------------------------------- | --------------- | --------------------------- |
| `CF_AGENT_USE_CHAT_REQUEST`      | Client → Server | Send a chat message         |
| `CF_AGENT_USE_CHAT_RESPONSE`     | Server → Client | Stream response chunks      |
| `CF_AGENT_CHAT_MESSAGES`         | Server → Client | Broadcast updated messages  |
| `CF_AGENT_CHAT_CLEAR`            | Bidirectional   | Clear conversation          |
| `CF_AGENT_CHAT_REQUEST_CANCEL`   | Client → Server | Cancel active stream        |
| `CF_AGENT_TOOL_RESULT`           | Client → Server | Provide tool output         |
| `CF_AGENT_TOOL_APPROVAL`         | Client → Server | Approve or reject a tool    |
| `CF_AGENT_MESSAGE_UPDATED`       | Server → Client | Notify of message update    |
| `CF_AGENT_STREAM_RESUMING`       | Server → Client | Notify of stream resumption |
| `CF_AGENT_STREAM_RESUME_REQUEST` | Client → Server | Request stream resume check |

#### Correlate terminal frames with sent messages

A `CF_AGENT_USE_CHAT_RESPONSE` frame names its request by `id`. Terminal frames
(`done: true` or `error: true`) also carry `messageIds`: the ids of the user
messages at the end of the request's `messages`. One send carries one id, and
queued sends that arrive together carry several. This applies to completion,
errors before or during the stream, skipped and cancelled requests, and
terminals replayed on reconnect.

The final `done` frame of a request can also carry `outcome`: `"completed"`,
`"error"`, `"aborted"`, `"skipped"`, or `"recovering"`. When it is absent, the
request errored if that frame or an earlier frame for the request carried
`error: true`, and completed otherwise. A request that is recovered keeps its id, in
`AIChatAgent` and in `Think`: its reply goes on streaming under it, and it ends
once. `"recovering"` came from Think 0.24, where the request stopped and
recovery continued the same turn under a new request.

React applications should use [`onTurnEnd`](#settle-sends-when-a-turn-ends),
which applies these rules for you. Without React, read the frames directly:

```ts
const erroredRequests = new Set<string>();

agent.addEventListener("message", (event) => {
  const frame = JSON.parse(event.data);
  if (frame.type !== "cf_agent_use_chat_response") return;
  if (frame.error) erroredRequests.add(frame.id);
  if (!frame.done) return;
  const errored = erroredRequests.delete(frame.id);
  const outcome = frame.outcome ?? (errored ? "error" : "completed");
  if (outcome !== "recovering" && frame.messageIds) {
    settlePendingSends(frame.messageIds, outcome);
  }
});
```

`messageIds` is absent when the request did not end with a user message, or
when the server no longer has a record of the request.

## Examples

- [AI Chat Example](https://github.com/cloudflare/agents/tree/main/examples/ai-chat) — Modern example with server tools, client tools, and approval
- [Dynamic Tools](https://github.com/cloudflare/agents/tree/main/examples/dynamic-tools) — SDK/platform pattern with dynamic client-defined tools
- [Resumable Stream Chat](https://github.com/cloudflare/agents/tree/main/examples/resumable-stream-chat) — Automatic stream resumption demo
- [Human in the Loop Guide](https://github.com/cloudflare/agents/tree/main/guides/human-in-the-loop) — Tool approval with `needsApproval` and `onToolCall`
- [Playground](https://github.com/cloudflare/agents/tree/main/examples/playground) — Kitchen-sink demo of all SDK features

## Upgrading from `@cloudflare/ai-chat` 0.12

Upgrade `agents`, `@cloudflare/ai-chat` and `@cloudflare/think` together. What changes for an app:

- **Recovery is another attempt of the same turn.** A recovered `AIChatAgent` request keeps its request id and ends once; a tab no longer sees an end with `outcome: "recovering"` followed by a new request. `saveMessages()` and `continueLastTurn()` resolve once recovery has finished the turn, with how it ended.
- **Recovery no longer calls `continueLastTurn()` or `waitUntilStable()`.** An override of either does not see or change a recovery; move that code to [`onChatRecovery`](#onchatrecovery). `AIChatAgent` logs a warning once when it finds a `continueLastTurn()` override; calls you make to `continueLastTurn()` yourself still go through it. Recovery no longer calls `hasPendingClientInteraction()` either. `chatRecovery.stableTimeoutMs` has no effect and can be removed.
- **A turn stores its own messages.** An override of `persistMessages()` does not see a turn's writes; use [`sanitizeMessageForPersistence()`](#sanitizemessageforpersistence) to change what is stored, and [`onChatResponse`](#onchatresponse) to act after a reply is stored.
- **A reply that finished with reasoning alone is kept** in the transcript. If your `onChatMessage` sends `this.messages` to Anthropic, leave a reply's trailing reasoning out of the request yourself, as before; see [Reasoning at the end of a reply](./client-tools-continuation.md#reasoning-at-the-end-of-a-reply).
- **After a tool answer or an approval**, the continuation's chunks reach each tab once, live; the tab that answered is no longer also sent a replay of them.
- **A turn recovery gives up on reports its end.** `onChatResponse` is called once with `status: "error"` and the terminal message, after `onExhausted`; on 0.12 only `onExhausted` heard of it. `onError` hears of an `onChatMessage` failure once per turn.
- **Rate limits and provider outages can be recovered.** On 0.12 a turn whose model call failed with a rate limit or a server error ended with the error. Now recovery retries it within the `chatRecovery` budget, waiting as long as the provider's `Retry-After` asks (up to 60 s), when the provider's error fails the stream. By default it does not: `toUIMessageStreamResponse()` replaces the error with text and the turn still ends, and a provider's error thrown out of `onChatMessage` ends the turn too, as on 0.12. See the `onError` under [Stream recovery](#stream-recovery).
- **A new message moves a waiting call on.** Before each turn, tool calls and approvals an earlier reply left pending are failed (`chat:transcript:repaired`), so the new message is answered. On 0.12 a client tool left waiting made the new message's turn end in an error with no reply, and a waiting approval was left out of the model's request.
- **`saveMessages()` on a turn that stalls.** It resolves when recovery has finished the reply, with how it ended. On 0.12 it resolved `aborted` at the stall while recovery went on to finish the reply.
- **`maxPersistedMessages` holds.** A tab that still shows messages the limit removed does not bring them back with its next message. On 0.12 they were stored again and pushed newer ones out.
- **Ends a tab sees.** A request whose `onChatMessage` returns no response ends with `outcome: "skipped"`. A clear ends requests as before: a reply that is streaming ends `aborted` and nothing of it is kept, and a request waiting behind it ends `skipped`.
- **A continued reply ends its request in a user message.** While `onChatMessage` runs to continue a reply that was cut off mid-stream, `this.messages` ends in one user message (id `cf_continue_checkpoint`) asking the model to carry on, so OpenAI and Workers AI models no longer start the reply again. It is never stored or sent to a tab. If your `onChatMessage` builds its request from something other than `this.messages`, end a continuation's request in a user message yourself.
- **A turn cut off before the upgrade** is carried over under its request id, with the recovery budget of a new turn.
- **A message queued at the moment of the upgrade is not answered.** A message that is queued behind a streaming reply when you deploy the upgrade from 0.12 is stored but not answered, so it stays in the chat with no reply: send it again if it has none. That is what a redeploy on 0.12 does too, because its queue is in memory. From this release on, a queued message survives a redeploy.
- **`agents/chat` exports less.** It is the entry `@cloudflare/ai-chat` and `@cloudflare/think` build on, and it no longer exports the internals their released versions used. Code that imported one of these names from `agents/chat` fails at bundle time with a missing export. Remove the import, or use the hook or option on `AIChatAgent` or `Think` that does the same job. The 117 names: `AGENT_TOOL_STREAM_PROGRESS_BUMP_THROTTLE_MS`, `AbortRegistry`, `AgentToolBroadcastHooks`, `AgentToolEvent`, `AgentToolEventMessage`, `AgentToolEventState`, `AgentToolProgressEmitHooks`, `AgentToolProgressEmitResult`, `AutoContinuationController`, `AutoContinuationHost`, `BeginChatRecoveryIncidentInput`, `BeginChatRecoveryIncidentResult`, `BroadcastStreamEvent`, `BroadcastStreamState`, `BroadcastTransitionResult`, `CHAT_RECOVERING_FLAG_TTL_MS`, `CHAT_RECOVERING_KEY`, `CHAT_RECOVERY_ALARM_DEBOUNCE_MS`, `CHAT_RECOVERY_CANCELLED_REASON`, `CHAT_RECOVERY_INCIDENT_TTL_MS`, `CHAT_RECOVERY_STABLE_RETRY_DELAY_SECONDS`, `CHAT_STREAM_PROGRESS_CREDIT_THROTTLE_MS`, `ChatConnection`, `ChatProtocolEvent`, `ChatRecoveryAttempt`, `ChatRecoveryCodec`, `ChatRecoveryHandoff`, `ChatRecoveryIncidentEvent`, `ChatRecoveryKind`, `ChatRecoveryScheduleReason`, `ChatRecoveryTaskReason`, `ChatRecoveryTrigger`, `ChatStreamStatus`, `ChatTurnClosureEntry`, `ChatTurnOutcome`, `ChatTurnTaskHooks`, `ChunkAction`, `ChunkResult`, `ClassifyRecoveredTurnInput`, `ContinuationConnection`, `ContinuationDeferred`, `ContinuationPending`, `ContinuationSpec`, `ContinuationState`, `DEFAULT_CHAT_RECOVERY_MAX_INTERRUPTED_ATTEMPTS`, `DEFAULT_CHAT_RECOVERY_MAX_WORK`, `DEFAULT_CHAT_RECOVERY_NO_PROGRESS_TIMEOUT_MS`, `DEFAULT_CHAT_RECOVERY_STABLE_TIMEOUT_MS`, `DEFAULT_CHAT_RECOVERY_TERMINAL_MESSAGE`, `DispatchRecoveredTurnInput`, `EnforceRowSizeLimitOptions`, `EnqueueOptions`, `EvaluateChatRecoveryIncidentInput`, `EvaluateChatRecoveryIncidentResult`, `InvokeOnChatRecoveryInput`, `KV_DELETE_MAX_KEYS`, `MAX_BOUND_PARAMS`, `NormalizedMessageConcurrency`, `PendingChatTerminal`, `PersistOrphanedPartialInput`, `PersistReconstructedOrphanOptions`, `PreStreamTurns`, `ProgressCreditThrottle`, `ROW_MAX_BYTES`, `RecoveryPartial`, `RepairInterruptedToolPartsOptions`, `RepairInterruptedToolPartsResult`, `ResumableStream`, `ResumeHandshakeHost`, `STREAM_RESUME_NONE_REASONS`, `SnapshotMessage`, `StreamAccumulatorOptions`, `StreamProgressCreditThrottle`, `StreamResumeNoneReason`, `SubmitConcurrencyController`, `SubmitConcurrencyDecision`, `TIMED_OUT`, `TextSegmentChunk`, `TextSegmentEvent`, `TruncateOptions`, `TruncateToolResultsOptions`, `TurnQueue`, `TurnResult`, `applyAgentToolEvent`, `applyLateToolInput`, `awaitWithDeadline`, `broadcastTransition`, `buildInClauseStrings`, `bumpChatRecoveryProgress`, `byteLength`, `chatRecoveryBackoffSeconds`, `chatRecoveryTaskRunOptions`, `classifyAgentToolChildRecovery`, `createAgentToolEventState`, `crossMessageToolResultUpdate`, `dispatchChatRecoveryToHandoff`, `drainInteractionApplies`, `enforceRowSizeLimit`, `hasIncompleteToolBatch`, `interceptAgentToolBroadcast`, `isLateToolInputChunk`, `isPlatformFailure`, `isPositionlessAgentToolChunk`, `iterateWithStallWatchdog`, `lateToolInputForwardChunks`, `listActiveChatRecoveryIncidents`, `partAwaitsClientInteraction`, `pausedExecutionUpdate`, `pendingChatTerminal`, `persistReconstructedOrphan`, `readChatRecoveryProgress`, `recordChatTerminal`, `repairInterruptedToolParts`, `resolveToolMergeId`, `shouldCreditStreamProgress`, `toolPartHasSettledResult`, `withOriginMessageIds`.

- **A recovered reply that waits on a client tool or approval** ends its recovery at once (`chat:recovery:skipped`, reason `awaiting_client_interaction`); the client's answer then starts an ordinary continuation. Tabs are sent `cf_agent_chat_recovering` off before `cf_agent_message_updated` in that case, and on then off when `onChatRecovery` declines to recover a stalled stream.

- **The current AI SDK 7.x releases.** `AIChatAgent` and the React hooks pass their test suites on `ai` 7.0.187 and `@ai-sdk/react` 4.0.192 (the newest when this was measured).

### Rolling back

You can roll back to the previous release (`agents` 0.34, `@cloudflare/ai-chat` 0.12, `@cloudflare/think` 0.24; measured on their latest patch versions) and forward again, more than once; roll all three packages back together. The previous release starts and serves each time.

- **Nothing the previous release wrote is lost or run twice.** The agent's state, its messages, its schedules and its MCP servers are there after a rollback and after the roll-forward. A schedule does not run twice. A tool approval the previous release asked for and this release answered is not offered again, and its tool runs once. A client tool call the previous release asked for and this release answered is not asked again; one that is still open at a rollback can be answered on the previous release, and the reply is continued as it is without a rollback (automatically, or by your follow-up message when `autoContinueAfterToolResult` is `false`), once.
- **What only this release knows waits for it.** A turn that was running at the moment of the rollback is not continued or ended by the previous release, and a returning tab is told there is nothing to resume. After the roll-forward, a turn that was running at the rollback is finished once: a reply that was streaming or waiting to retry, and a turn that was running an agent tool (its cut tool call is stored as an error). If the user sent a newer message on the previous release during the rollback, a reply that this release was writing at the rollback is still finished after the roll-forward, and it is stored after the newer exchange. A turn that the previous release started during the rollback and that is running an agent tool at the roll-forward ends with an error; the user's message is kept. A message that was queued behind a streaming reply at the rollback is answered once after the roll-forward (in a sub-agent, once that sub-agent next starts: when it is used, or, for a sub-agent of a top-level agent, when that agent runs again); the previous release does not see requests that only this release held.

Four limits:

- This release rebuilds the table that holds compactions; the previous release works with it.
- After a rollback and roll-forward, an idle agent whose only due work is a reply that was cut finishes that reply the next time it is used; an agent with other due work finishes it by itself. On an ordinary upgrade it is finished right after the deploy.
- A schedule that a sub-agent made on this release does not run on the previous release. After the roll-forward it runs once, without a call to that sub-agent, once its parent agent has run again: a one-off that fell due runs once, and a recurring one catches up once and then runs on time. A root agent's schedules run on the previous release as usual.
- A fiber that was started under a key on this release runs once more on the previous release if the same key is used there during a rollback. This release is not affected.

An agent that upgraded reads 25 more rows at each start than an agent created on this release, until a later release removes the previous release's tables; its first start after the upgrade carries the old rows over once.

## Related Docs

- [Client SDK](./client-sdk.md) — `useAgent` hook and `AgentClient` class
- [Durable Execution](./durable-execution.md) — `runFiber()`, `stash()`, and crash recovery
- [Long-Running Agents](./long-running-agents.md) — lifecycle, recovery patterns, and provider-specific strategies
- [Human in the Loop](./human-in-the-loop.md) — Approval flows and manual intervention patterns
- [Resumable Streaming](./resumable-streaming.md) — How stream resumption works
- [Client Tools Continuation](./client-tools-continuation.md) — Advanced client-side tool patterns
- [Migration to AI SDK v6](./migration-to-ai-sdk-v6.md) — Upgrading from AI SDK v5
