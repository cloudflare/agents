# @cloudflare/ai-chat

AI chat agents with automatic message persistence, resumable streaming, and tool support. Built on Cloudflare Durable Objects and the [AI SDK](https://ai-sdk.dev).

## Install

```sh
npm install @cloudflare/ai-chat agents ai workers-ai-provider
```

React clients also need the optional React peers:

```sh
npm install @ai-sdk/react react
```

## Quick Start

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

That gives you: automatic message persistence in SQLite, resumable streaming on disconnect/reconnect, and real-time WebSocket delivery to all connected clients.

### Client

```tsx
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";

function Chat() {
  const agent = useAgent({ agent: "ChatAgent" });
  const { messages, sendMessage, clearHistory, status } = useAgentChat({
    agent
  });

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
          sendMessage({
            role: "user",
            parts: [{ type: "text", text: input.value }]
          });
          input.value = "";
        }}
      >
        <input name="input" placeholder="Type a message..." />
      </form>
    </div>
  );
}
```

### cloudflare.config.ts

```typescript
// cloudflare.config.ts
import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "my-chat",
  entrypoint,
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  exports: {
    ChatAgent: exports.durableObject({ storage: "sqlite" })
  }
});

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
export default defineConfig({
  worker: {
    ...worker,
    env: {
      AI: bindings.ai({ dev: { remote: true } }),
      ChatAgent: bindings.durableObject({ worker, exportName: "ChatAgent" })
    }
  }
});
```

## Tools

### Server-side tools

Tools with an `execute` function run on the server automatically:

```typescript
import { createWorkersAI } from "workers-ai-provider";
import { streamText, convertToModelMessages, isStepCount, tool } from "ai";
import { z } from "zod";

export class ChatAgent extends AIChatAgent {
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
      stopWhen: isStepCount(5)
    });

    return result.toUIMessageStreamResponse();
  }
}
```

### Client-side tools

Tools without `execute` are handled on the client via `onToolCall`. Use this for tools that need browser APIs (geolocation, clipboard, camera):

```typescript
// Server: define tool without execute
getLocation: tool({
  description: "Get the user's location from their browser",
  inputSchema: z.object({})
  // No execute -- client handles it
});
```

```tsx
// Client: handle via onToolCall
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

### Tool approval (human-in-the-loop)

Use `needsApproval` for tools that require user confirmation before executing:

```typescript
// Server
processPayment: tool({
  description: "Process a payment",
  inputSchema: z.object({ amount: z.number(), recipient: z.string() }),
  needsApproval: async ({ amount }) => amount > 100, // Only require approval for large amounts
  execute: async ({ amount, recipient }) => charge(amount, recipient)
});
```

```tsx
// Client
const { messages, addToolApprovalResponse } = useAgentChat({ agent });

// When rendering tool parts with state === "approval-requested":
<button onClick={() => addToolApprovalResponse({ id: approvalId, approved: true })}>
  Approve
</button>
<button onClick={() => addToolApprovalResponse({ id: approvalId, approved: false })}>
  Reject
</button>
```

### Agent tools

`AIChatAgent` subclasses can be used as retained, streaming agent tools from a
parent agent through `runAgentTool()` or `agentTool()`:

```typescript
import { AIChatAgent } from "@cloudflare/ai-chat";
import { agentTool } from "agents/agent-tools";
import { convertToModelMessages, streamText } from "ai";
import { z } from "zod";

export class Summarizer extends AIChatAgent<Env> {
  protected override formatAgentToolInput(input: { text: string }, request) {
    return {
      id: `agent-tool-${request.runId}-input`,
      role: "user",
      parts: [{ type: "text", text: `Summarize:\n\n${input.text}` }]
    };
  }

  async onChatMessage() {
    const result = streamText({
      model: this.env.MODEL,
      messages: await convertToModelMessages(this.messages)
    });

    return result.toUIMessageStreamResponse();
  }
}

export class ChatAgent extends AIChatAgent<Env> {
  async onChatMessage() {
    const result = streamText({
      model: this.env.MODEL,
      messages: await convertToModelMessages(this.messages),
      tools: {
        summarize: agentTool(Summarizer, {
          description: "Summarize long text in a separate retained agent.",
          inputSchema: z.object({ text: z.string() })
        })
      }
    });

    return result.toUIMessageStreamResponse();
  }
}
```

Agent-tool turns are headless. Server-side tools work normally, but
browser-provided client tools are not available unless you design a separate
server-side or parent-mediated handoff. Override `formatAgentToolInput()`,
`getAgentToolOutput()`, and `getAgentToolSummary()` when you need structured
inputs or outputs.

## Resumable Streaming

Streams automatically resume on disconnect/reconnect. No configuration needed.

When a client disconnects mid-stream, chunks are buffered in SQLite. On reconnect, the client receives all buffered chunks and continues receiving the live stream.

This handles browser disconnects, navigation, and React cleanup while the Durable Object keeps running. Durable chat recovery separately handles the Durable Object itself being evicted during a model call.

## Durable Chat Recovery

Every `AIChatAgent` turn runs in a durable recovery fiber, so turns can survive Worker deploys, Durable Object eviction, or process restarts. Assign a `chatRecovery` object only when you need to tune budgets or terminal behavior:

```typescript
import type {
  ChatRecoveryContext,
  ChatRecoveryOptions
} from "@cloudflare/ai-chat";

export class ChatAgent extends AIChatAgent<Env> {
  override chatRecovery = {
    maxAttempts: 6,
    terminalMessage: "The assistant was interrupted. Please try again."
  };

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    console.log("Recovering", ctx.incidentId, ctx.recoveryKind);
    return {}; // persist partial output and continue/retry when possible
  }
}
```

`chatRecovery = false` is no longer supported. Previously compiled JavaScript that still supplies `false` receives the default durable configuration. If automatic continuation is unsafe, return `{ continue: false }` from `onChatRecovery()`; use durable state for cancellation or side-effect guards, and configure recovery budgets for cost control.

See [`docs/agents/chat-agents.md`](../../docs/agents/chat-agents.md#stream-recovery) for migration guidance, provider-specific recovery strategies, and observability events.

Generic client stream abort/cleanup is local-only by default: the server turn continues and can be resumed later. An explicit `stop()` still cancels the server turn:

```tsx
const { messages, stop } = useAgentChat({ agent });
```

If your app intentionally wants client lifecycle to own server lifecycle, opt in to cancellation on client abort:

```tsx
const { messages } = useAgentChat({
  agent,
  cancelOnClientAbort: true
});
```

Use this for request-lifetime or token-saving flows. Explicit `stop()` is always
server-side cancellation regardless of `cancelOnClientAbort`.

Disable resume with `resume: false`:

```tsx
const { messages } = useAgentChat({ agent, resume: false });
```

## Overlapping Messages

When users submit a new message while another turn is still active, `AIChatAgent`
can queue, collapse, or drop the overlap server-side:

```typescript
export class ChatAgent extends AIChatAgent {
  messageConcurrency = "latest";

  async onChatMessage() {
    // ...
  }
}
```

Available strategies:

- `"queue"` (default) — process every submit in order
- `"latest"` — keep only the newest overlapping submit and skip any older queued overlap turns
- `"merge"` — queue overlapping submits, then collapse their queued user messages into one combined follow-up user turn
- `"drop"` — ignore overlapping submits
- `{ strategy: "debounce", debounceMs: 750 }` — wait for a quiet window, then run only the latest submit

**Choosing a strategy:** Use `"latest"` for focused assistants where the user
can correct themselves mid-stream. Use `"queue"` or `"merge"` for messaging
apps where every message matters. Use `"drop"` to prevent double-sends. Use
`"debounce"` when users send bursts of short messages.

**What the user sees:** With `"queue"`, every message gets its own response.
With `"latest"`, all messages appear but only the last overlapping one gets a
response. With `"merge"`, overlapping messages are collapsed into one. With
`"drop"`, the overlapping message briefly appears then disappears (rollback).

This setting only affects overlapping `sendMessage()` submits. Regenerate,
tool continuations, approvals, and programmatic `saveMessages()` calls keep the
existing serialized behavior. When `debounceMs` is missing or invalid,
`AIChatAgent` falls back to the default `750` ms window.

Pass a function to `saveMessages()` to derive from the latest transcript when
the turn actually starts — useful for schedule callbacks and webhook handlers
where messages may have changed since the call was made:

```typescript
await this.saveMessages((messages) => [
  ...messages,
  {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "Scheduled follow-up" }]
  }
]);
```

`saveMessages()` returns `{ requestId, status }`. The `status` field is
`"completed"` when the turn ran, `"skipped"` when it was invalidated mid-flight
(e.g. by a `chat-clear`), or `"aborted"` when an external `AbortSignal` cancelled
it. Pass `options.signal` to cancel a programmatic turn from outside without
knowing the internally-generated request id:

```typescript
const controller = new AbortController();
const result = await this.saveMessages([userMsg], {
  signal: controller.signal
});
if (result.status === "aborted") {
  // ...
}
```

This is the same shape `Think.saveMessages` uses — see
[`cloudflare/agents#1406`](https://github.com/cloudflare/agents/issues/1406)
for the agent-tool orchestration pattern that motivated the API. The shipped
agent-tool API is documented in
[`docs/agents/agent-tools.md`](../../docs/agents/agent-tools.md).

## Storage Management

### Limiting stored messages

Cap the number of messages kept in SQLite:

```typescript
export class ChatAgent extends AIChatAgent {
  maxPersistedMessages = 200; // Keep last 200 messages

  async onChatMessage() {
    // ...
  }
}
```

Oldest messages are deleted when the count exceeds the limit. This controls storage only -- it does not affect what is sent to the LLM.

### Controlling LLM context

Use the AI SDK's `pruneMessages()` to control what is sent to the model, independently of what is stored:

```typescript
import { createWorkersAI } from "workers-ai-provider";
import { streamText, convertToModelMessages, pruneMessages } from "ai";

export class ChatAgent extends AIChatAgent {
  maxPersistedMessages = 200;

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
}
```

### Row size protection

Messages approaching SQLite's 2MB row limit are automatically compacted. Large tool outputs are replaced with an LLM-friendly summary that instructs the model to suggest re-running the tool. Compacted messages include `metadata.compactedToolOutputs` so clients can detect and display this gracefully.

## Custom Request Data

Include custom data with every chat request using the `body` option:

```tsx
const { messages, sendMessage } = useAgentChat({
  agent,
  body: {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userId: "abc"
  }
});

// Or use a function for dynamic values:
body: () => ({ token: getAuthToken(), timestamp: Date.now() });
```

Access these fields on the server via `options.body`:

```typescript
async onChatMessage(onFinish, options) {
  const { timezone, userId } = options?.body ?? {};
}
```

## API Reference

### `AIChatAgent<Env, State, Props>`

Extends `Agent` from the `agents` package.

| Property / Method                    | Type                          | Description                                                                                                            |
| ------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `messages`                           | `ChatMessage[]`               | Current conversation messages (loaded from SQLite)                                                                     |
| `chatRecovery`                       | `ChatRecoveryConfig`          | Always-on durable recovery configuration. Assign an object to tune budgets and terminal behavior                       |
| `maxPersistedMessages`               | `number \| undefined`         | Max messages to keep in SQLite. Default: unlimited                                                                     |
| `messageConcurrency`                 | `MessageConcurrency`          | Concurrency strategy for `sendMessage()` submits. Default: `"queue"`                                                   |
| `onChatMessage(onFinish?, options?)` | Override                      | Handle incoming chat messages. Return a `Response`. `onFinish` is optional.                                            |
| `onChatRecovery(ctx)`                | Override                      | Customize recovery after a chat turn is interrupted                                                                    |
| `onChatResponse(result)`             | Override                      | Called after a chat turn completes. `result` has `message`, `requestId`, `status`, `continuation`                      |
| `persistMessages(messages)`          | `Promise<void>`               | Manually persist messages (usually automatic)                                                                          |
| `saveMessages(messages, options?)`   | `Promise<SaveMessagesResult>` | Persist messages and trigger `onChatMessage`. Accepts array or function. `options.signal` cancels the turn externally. |
| `waitUntilStable()`                  | `Promise<boolean>`            | Protected helper to wait until the conversation is fully stable                                                        |
| `resetTurnState()`                   | `void`                        | Protected helper to abort the active turn and invalidate queued continuations                                          |
| `hasPendingInteraction()`            | `boolean`                     | Protected helper to detect pending tool input or approval in assistant messages                                        |

### `useAgentChat(options)`

React hook for chat interactions. Wraps the AI SDK's `useChat` with WebSocket transport.

**Options:**

| Option                        | Type                                    | Description                                                                                                                |
| ----------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `agent`                       | `ReturnType<typeof useAgent>`           | Agent connection (required)                                                                                                |
| `onToolCall`                  | `({ toolCall, addToolOutput }) => void` | Handle client-side tool execution                                                                                          |
| `autoContinueAfterToolResult` | `boolean`                               | Auto-continue after client tool results. Default: `true`                                                                   |
| `resume`                      | `boolean`                               | Enable stream resumption. Default: `true`                                                                                  |
| `cancelOnClientAbort`         | `boolean`                               | Cancel the server turn when generic client stream abort/cleanup occurs. Explicit `stop()` always cancels. Default: `false` |
| `body`                        | `object \| () => object`                | Custom data sent with every request (see below)                                                                            |
| `prepareSendMessagesRequest`  | `(options) => { body?, headers? }`      | Advanced per-request customization                                                                                         |
| `getInitialMessages`          | `(options) => Promise<ChatMessage[]>`   | Custom initial message loader                                                                                              |

**Returns:**

| Property                  | Type                               | Description                                             |
| ------------------------- | ---------------------------------- | ------------------------------------------------------- |
| `messages`                | `ChatMessage[]`                    | Chat messages                                           |
| `sendMessage`             | `(message) => void`                | Send a message                                          |
| `clearHistory`            | `() => void`                       | Clear conversation                                      |
| `addToolOutput`           | `({ toolCallId, output }) => void` | Provide tool output                                     |
| `addToolApprovalResponse` | `({ id, approved }) => void`       | Approve/reject a tool                                   |
| `setMessages`             | `(messages \| updater) => void`    | Set messages (syncs to server)                          |
| `status`                  | `string`                           | `"idle"` \| `"submitted"` \| `"streaming"` \| `"error"` |

### Exports

| Import path                 | What it provides                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| `@cloudflare/ai-chat`       | `AIChatAgent`, `ChatMessage`, `createToolsFromClientSchemas`, `ChatRecoveryContext`, `ChatRecoveryConfig` |
| `@cloudflare/ai-chat/react` | `useAgentChat`                                                                                            |
| `@cloudflare/ai-chat/types` | `MessageType`, `OutgoingMessage`, `IncomingMessage`                                                       |

## Examples

- [Resumable streaming chat](../../examples/resumable-stream-chat/) -- automatic stream resumption
- [Human-in-the-loop guide](../../guides/human-in-the-loop/) -- tool approval with `needsApproval` + `onToolCall`
- [Playground](../../examples/playground/) -- kitchen-sink demo of all SDK features

## License

MIT
