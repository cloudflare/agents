# Sub-agents and Programmatic Turns

Think works as both a top-level agent (WebSocket to browser) and a sub-agent (RPC from a parent agent). It also supports programmatic turns — injecting messages and triggering model turns without a WebSocket connection.

This page focuses on Think's `chat()` RPC surface and programmatic turns. For the generic framework primitives underneath (`subAgent`, `onBeforeSubAgent`, `useAgent({ sub })`, `parentAgent`, `hasSubAgent`, `listSubAgents`, routing shape), see [Sub-agents](https://github.com/cloudflare/agents/blob/main/docs/agents/sub-agents.md).

For a quick comparison of `chat()`, `saveMessages()`, `submitMessages()`, and
agent tools, see [Choosing a turn API](./index.md#choosing-a-turn-api).

## Sub-agent via chat()

When used as a sub-agent, the `chat()` method runs a full turn (persist user message, run agentic loop, persist assistant response) and streams events via a callback.

```typescript
async chat(
  userMessage: string | UIMessage,
  callback: StreamCallback,
  options?: ChatOptions
): Promise<void>
```

### StreamCallback

```typescript
interface StreamCallback {
  onStart(event: { requestId: string }): void | Promise<void>;
  onEvent(json: string): void | Promise<void>;
  onDone(): void | Promise<void>;
  onError(error: string): void | Promise<void>;
  onInterrupted?(): void | Promise<void>;
}
```

| Method            | When it fires                                                                        |
| ----------------- | ------------------------------------------------------------------------------------ |
| `onStart(event)`  | Before work starts; exposes the request id for cancellation                          |
| `onEvent(json)`   | For each streaming chunk (JSON-serialized UIMessageChunk)                            |
| `onDone()`        | After the turn completes and the assistant message is persisted                      |
| `onError(error)`  | On error during the turn                                                             |
| `onInterrupted()` | The stream stalled and recovery took over, so neither `onDone` nor `onError` follows |

Each call ends with exactly one of `onDone`, `onError`, or `onInterrupted`. If you bridge `chat()` to an HTTP response (for example, a server-sent events stream), close the response in `onInterrupted` as well. Otherwise a stalled turn leaves the response open. The recovered answer is persisted and broadcast to WebSocket clients, not sent to this callback.

That holds for a call you do not cancel (see [Cancelling a sub-agent turn](#cancelling-a-sub-agent-turn)), while the parent's isolate lives. `onInterrupted` is optional: a caller that leaves it out hears nothing for an interrupted turn. If the parent restarts in the middle of a call (a deploy or another reset), the call ends with the parent and no callback follows; the child's turn is not ended by it, and the child's own recovery continues it or gives it up as for any interrupted turn. A parent that must know how it ended asks the child after its own restart.

### ChatOptions

```typescript
interface ChatOptions {
  signal?: AbortSignal;
}
```

| Field    | Description                                 |
| -------- | ------------------------------------------- |
| `signal` | `AbortSignal` to cancel the turn mid-stream |

Tools belong to the child agent. Define durable capabilities with the child's `getTools()`, extensions, MCP tools, or client tool schemas. Legacy callers that pass `options.tools` to `chat()` get a warning and the value is ignored.

### Example: Parent agent calling a child

```typescript
import { Think, Session } from "@cloudflare/think";
import type { StreamCallback } from "@cloudflare/think";

export class ParentAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  async delegateToChild(task: string) {
    const child = await this.subAgent(ChildAgent, "child-1");

    const chunks: string[] = [];
    await child.chat(task, {
      onStart: (event) => {
        console.log("Child started:", event.requestId);
      },
      onEvent: (json) => {
        chunks.push(json);
        // Optionally forward to a connected client
      },
      onDone: () => {
        console.log("Child completed");
      },
      onError: (error) => {
        console.error("Child failed:", error);
      }
    });

    return chunks;
  }
}

export class ChildAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  getSystemPrompt() {
    return "You are a research assistant. Analyze data and report findings.";
  }
}
```

### Passing a string vs UIMessage

`chat()` accepts either a plain string or a `UIMessage`. A string is auto-wrapped:

```typescript
// These are equivalent:
await child.chat("Analyze this data", callback);
await child.chat(
  {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "Analyze this data" }]
  },
  callback
);
```

### Cancelling a sub-agent turn

Use `onStart` and `cancelChat()` for RPC-safe cancellation across a
sub-agent boundary:

```typescript
let requestId: string | undefined;

const callback: StreamCallback = {
  onStart(event) {
    requestId = event.requestId;
  },
  onEvent(json) {
    // Forward stream chunks.
  },
  onDone() {},
  onError(error) {
    console.error(error);
  }
};

const turn = child.chat("Long analysis task", callback);

// Later, from another RPC call or failure handler:
if (requestId) {
  await child.cancelChat(requestId, "client disconnected");
}

await turn;
```

If the caller and callee are not separated by Workers RPC, you can also pass an
`AbortSignal` to cancel mid-stream:

```typescript
const controller = new AbortController();

setTimeout(() => controller.abort(), 30_000);

await child.chat("Long analysis task", callback, {
  signal: controller.signal
});
```

When aborted, the partial assistant message is still persisted.

A turn you cancel gets no `onDone` and no `onError`, whatever reason the abort carries: `controller.abort()`, `controller.abort("moved on")` and `controller.abort(new Error("moved on"))` all end the turn `aborted`. The promise `chat()` returns resolves, and that is the signal the turn is over. A turn cancelled before it started, while it waited behind another turn, stores nothing, the user message included, and never calls the model.

If the chat is cleared while the turn waits or streams, the callback gets `onError("The chat was cleared before the turn finished.")` and nothing of the turn is stored.

---

## Programmatic Turns with saveMessages

`saveMessages` injects messages and triggers a model turn without a WebSocket connection. Use for scheduled responses, webhook-triggered turns, proactive agents, or chaining from `onChatResponse`.

```typescript
async saveMessages(
  messages: UIMessage[] | ((current: UIMessage[]) => UIMessage[] | Promise<UIMessage[]>),
  options?: SaveMessagesOptions
): Promise<SaveMessagesResult>
```

Returns `{ requestId, status, error?, reason? }` where `status` is `"completed"`, `"error"`, `"skipped"`, or `"aborted"`.

| `status`      | When                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `"completed"` | Turn ran to completion.                                                                                      |
| `"error"`     | Turn started but the stream reported an error. `error` contains the stream error message when available.     |
| `"skipped"`   | The chat was cleared (`chat-clear`) before the turn finished, whether it was waiting or already streaming.   |
| `"aborted"`   | The turn did not run to completion. `reason` says why (see below). Partial assistant chunks still persisted. |

An `aborted` result carries a `reason`:

- `"stopped"`: something stopped the turn (`options.signal`, `chat-request-cancel`, `abortAllRequests()`). No reply will follow.
- `"interrupted"`: the reply was cut off, for example by a stalled or dropped provider stream, and handed to [chat recovery](https://developers.cloudflare.com/agents/api-reference/durable-execution/). Nobody stopped it, and the reply may still arrive, because recovery continues or retries the turn on its own. Do not treat this as a user cancel.

### Static messages

```typescript
await this.saveMessages([
  {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "Time for your daily summary." }]
  }
]);
```

### Function form

When multiple `saveMessages` calls queue up, the function form runs with the latest messages when the turn actually starts:

```typescript
await this.saveMessages((current) => [
  ...current,
  {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "Continue your analysis." }]
  }
]);
```

### Scheduled responses

A sub-agent that declares scheduled tasks arms its own, and its root wakes it
when one is due. For a schedule that runs once and fans out, declare the task
on the root:

```typescript
export class MyAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  getScheduledTasks(): ThinkScheduledTasks {
    return {
      dailyReport: {
        schedule: "every day at 09:00",
        timezone: "UTC",
        handler: async () => {
          for (const { name } of this.listSubAgents(ChildAgent)) {
            const chat = await this.subAgent(ChildAgent, name);
            await chat.submitMessages([
              {
                id: crypto.randomUUID(),
                role: "user",
                parts: [{ type: "text", text: "Generate the daily report." }]
              }
            ]);
          }
        }
      }
    };
  }
}
```

For a schedule per user, give each user their own Durable Object and declare
the task there.

### Chaining from onChatResponse

Start a follow-up turn after the current one completes:

```typescript
async onChatResponse(result: ChatResponseResult) {
  if (result.status === "completed" && this.needsFollowUp(result.message)) {
    await this.saveMessages([{
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "Now summarize what you found." }]
    }]);
  }
}
```

### External cancellation with `options.signal`

`saveMessages` accepts an `AbortSignal` so callers can cancel the turn from outside without knowing the internally-generated request id. The signal is linked to Think's per-turn `AbortController`; when it aborts:

- the inference loop's signal aborts (the same path `chat-request-cancel` takes);
- partial chunks already streamed are persisted to the resumable stream;
- `saveMessages` resolves with `{ status: "aborted", reason: "stopped" }`;
- `onChatResponse` fires with `status: "aborted"`.

If the signal is **already aborted** when `saveMessages` is called, or aborts while the turn waits behind another turn, the turn does not start. Nothing is stored, the model is not called, and `onChatResponse` does not fire. A stop that lands after the messages are stored and before the model is called leaves the messages in the transcript and also fires no `onChatResponse`. A stop that lands after the reply finished changes nothing: the result is `completed`.

```typescript
class MyAgent extends Think<Env> {
  async runWithTimeout(text: string) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30_000);

    const { status } = await this.saveMessages(
      [
        {
          id: crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", text }]
        }
      ],
      { signal: controller.signal }
    );

    if (status === "aborted") {
      console.log("Turn cancelled by external signal");
    }
  }
}
```

#### Crossing DO boundaries

`AbortSignal` cannot be passed as an RPC argument across Durable Object boundaries — workerd's JSRPC layer rejects it at serialization time. Construct the controller **inside** the DO that calls `saveMessages` and bridge the parent's intent through a serializable mechanism.

For agent orchestration, prefer [Agent Tools](https://github.com/cloudflare/agents/blob/main/docs/agents/agent-tools.md). `runAgentTool()`
and `agentTool()` handle the parent abort signal, child-local `saveMessages({
signal })`, event forwarding, replay, and cleanup for Think and `AIChatAgent`
child agents.

For lower-level custom RPC patterns, return a `ReadableStream` from the child and
let the parent cancel its reader. workerd propagates that cancellation back to
the source stream's `cancel` callback, where the child can abort its local
controller.

#### Hibernation and recovery

Think chat recovery works in sub-agents. The underlying fiber is stored in the sub-agent's own SQLite database, and the top-level parent keeps a small index of active child fibers. When the parent alarm fires, it routes recovery checks into the owning sub-agent, so recovery runs with the sub-agent as `this` even if the child is otherwise idle. Recovered continuations can call `schedule()` inside the sub-agent — the top-level parent owns the physical alarm and routes the continuation back into the child.

The external signal lives in memory only. If the Durable Object hibernates mid-turn, the recovered turn runs via `continueLastTurn()` **without** the original `options.signal` — the listener was lost on eviction, and the recovery path has no way to reach back to the original caller.

In practice this means:

- A signal that aborts **after** the DO restarts has no effect on the recovered turn.
- Subclasses that need the recovered turn to honor a fresh signal should override `onChatRecovery` and reject continuation (`return { continue: false }`) when the original caller is gone.
- Recovery is best for long-lived chat sub-agents that have their own client reconnect path. Agent tools define a parent-side replay and terminal-state policy for cases where the original parent forwarding loop is gone.
- If the parent restarts mid-agent-tool run, Agent Tools reattaches to the child's durable run, replays stored chunks, and waits for its real terminal result within the configured reattach budget.

See [`cloudflare/agents#1406`](https://github.com/cloudflare/agents/issues/1406) for the original motivation, and [Agent Tools](https://github.com/cloudflare/agents/blob/main/docs/agents/agent-tools.md) for the shipped orchestration API.

---

## continueLastTurn

Resume the last assistant turn without injecting a new user message. Useful after tool results are received or after recovery from an interruption.

```typescript
protected async continueLastTurn(
  body?: Record<string, unknown>,
  options?: SaveMessagesOptions
): Promise<SaveMessagesResult>
```

Returns `{ requestId, status: "skipped" }` if the last message is not an assistant message.

A direct call persists the new response as a separate assistant message after the last one, which suits "generate more" or self-correction flows. Recovery continuations (after an eviction, deploy, or stream stall) are different: they stream into the interrupted assistant message, keeping its id and parts, so a recovered answer stays a single message.

Most applications do not call this directly. Treat `continueLastTurn()` as an
advanced subclass and recovery primitive; user-facing, server-triggered turns
usually use `saveMessages()` or `submitMessages()` instead.

The optional `body` parameter overrides the stored body for this continuation. If omitted, the last body from the previous turn is used. The optional `options.signal` accepts an external `AbortSignal` for cancellation, matching the `saveMessages` contract.

---

## Aborting in-flight turns

For callers that do not have access to the `requestId` but need a coarse "cancel whatever is running" handle (e.g. an RPC-driven sub-agent helper that runs one turn at a time), Think exposes two protected methods:

```typescript
protected abortRequest(requestId: string, reason?: unknown): void
protected abortAllRequests(): void
```

- **`abortRequest(id, reason?)`** — stop the request `id`, the same as a client `chat-request-cancel` or `cancelChat(id)`: its turn if one is running or queued, and a chat recovery of it that is scheduled or running.
- **`abortAllRequests()`** — abort every turn, running or waiting in the queue. A turn that had not started ends `aborted`: it stores nothing and does not call the model. Used by single-purpose sub-agents that do not track ids.

A stop ends the turn `aborted` whatever `reason` is. The model call or a hook that waits on the turn's `abortSignal` fails with that reason, and that failure is the stop, not an error: `onChatError` is not called and clients get no error frame.

For a turn that is running, both methods produce the same end state as `chat-request-cancel`: inference loop terminates, partial chunks persist, the turn's `ChatResponseResult` reports `status: "aborted"`. A turn that had not started has no `ChatResponseResult`. Prefer `options.signal` on `saveMessages` / `continueLastTurn` when driving a turn programmatically — it threads the abort intent in from turn start without requiring the caller to know the id.

---

## Chat Recovery

Think wraps chat turns in Durable Object fibers for durable execution. When a DO is evicted mid-turn, the turn can be recovered on restart. This works for top-level agents and sub-agents; for sub-agents, the top-level parent alarm drives recovery checks back into the child facet.

Every turn entry path is wrapped in `runFiber`: WebSocket chat, sub-agent `chat()` RPC, auto-continuation, `saveMessages()`, `submitMessages()` execution, and `continueLastTurn()`. Durable recovery is always enabled; use `chatRecovery` only to tune recovery budgets and terminal behavior.

### onChatRecovery

When an interrupted chat fiber is detected after DO restart, or when the stream-stall watchdog (`chatStreamStallTimeoutMs`) aborts a live turn, Think calls the `onChatRecovery` hook:

```typescript
onChatRecovery(ctx: ChatRecoveryContext): Promise<ChatRecoveryOptions | void>
```

### ChatRecoveryContext

| Field             | Type                       | Description                                                                            |
| ----------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| `incidentId`      | `string`                   | Stable ID for this recovery incident                                                   |
| `attempt`         | `number`                   | Current attempt number for this incident, starting at 1                                |
| `maxAttempts`     | `number`                   | Configured attempt cap before terminal exhaustion                                      |
| `recoveryKind`    | `"retry" \| "continue"`    | Whether recovery retries an unanswered user turn or continues a partial assistant turn |
| `streamId`        | `string`                   | The stream ID of the interrupted turn                                                  |
| `requestId`       | `string`                   | The request ID of the interrupted turn                                                 |
| `partialText`     | `string`                   | Text generated before the interruption                                                 |
| `partialParts`    | `MessagePart[]`            | Parts accumulated before the interruption                                              |
| `recoveryData`    | `unknown \| null`          | Data from `this.stash()` during the turn                                               |
| `messages`        | `UIMessage[]`              | Current conversation history                                                           |
| `lastBody`        | `Record<string, unknown>?` | Body from the interrupted turn                                                         |
| `lastClientTools` | `ClientToolSchema[]?`      | Client tools from the interrupted turn                                                 |
| `createdAt`       | `number`                   | Epoch milliseconds when the underlying fiber started                                   |

### ChatRecoveryOptions

| Field      | Type       | Description                                                       |
| ---------- | ---------- | ----------------------------------------------------------------- |
| `persist`  | `boolean?` | Whether to persist the partial assistant message                  |
| `continue` | `boolean?` | Whether to auto-continue with a new turn via `continueLastTurn()` |

### Example

```typescript
export class MyAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  async onChatRecovery(ctx: ChatRecoveryContext) {
    console.log(
      `Recovering turn ${ctx.requestId}, partial: ${ctx.partialText.length} chars`
    );
    return {
      persist: true,
      continue: true
    };
  }
}
```

With `persist: true`, the partial message is saved. With `continue: true`, Think calls `continueLastTurn()` after the agent reaches a stable state.

For pre-stream interruptions, where `ctx.streamId === ""` and `ctx.partialText === ""` but the latest persisted message is still the unanswered user message, Think retries that turn automatically unless `continue` is `false`.

```typescript
async onChatRecovery(ctx: ChatRecoveryContext): Promise<ChatRecoveryOptions> {
  if (!ctx.streamId && !ctx.partialText) {
    console.log("Recovering a pre-stream interruption");
  }
  return {};
}
```

To suppress continuation for turns that have been orphaned too long to safely replay, gate on `ctx.createdAt`:

```typescript
async onChatRecovery(ctx: ChatRecoveryContext): Promise<ChatRecoveryOptions> {
  if (Date.now() - ctx.createdAt > 2 * 60 * 1000) {
    return { continue: false };
  }
  return {};
}
```

### Recovery budgets and limits

Assign a `chatRecovery` object to tune how long recovery is allowed to run and when it is given up on. A turn that keeps making forward progress survives unbounded interruption — duration is not a bound — as long as it stays under the `maxRecoveryWork` backstop. Recovery is only sealed by one of the limits below.

`chatRecovery = false` is no longer supported. If automatic continuation is unsafe, return `{ continue: false }` from `onChatRecovery()`. For cancellation that must survive hibernation, store cancellation intent durably and check it in that hook. See [Controlling automatic continuation](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#controlling-automatic-continuation) for side-effect and cost guidance.

```typescript
export class MyAgent extends Think<Env> {
  chatRecovery = {
    maxAttempts: 10,
    noProgressTimeoutMs: 5 * 60 * 1000,
    maxRecoveryWork: 10_000,
    maxInterruptedAttempts: 5,
    terminalMessage: "The assistant was interrupted and could not recover.",
    // Consulted from the second recovery attempt onward. Return false to stop.
    // Called as `config.shouldKeepRecovering(ctx)`, so it is NOT bound to the
    // agent instance — track real token/cost spend in your own store keyed by
    // `ctx.recoveryRootRequestId`.
    async shouldKeepRecovering(ctx) {
      return (await getSpendForTurn(ctx.recoveryRootRequestId)) < MAX_SPEND;
    },
    async onExhausted(ctx) {
      console.warn("Recovery exhausted", ctx.incidentId, ctx.reason);
    }
  };
}
```

| Field                    | Default           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxAttempts`            | `10`              | Attempt cap. Resets on forward progress, so it catches a tight no-progress alarm loop, not a healthy long turn.                                                                                                                                                                                                                                                                                                                                                                   |
| `stableTimeoutMs`        | `10_000`          | How long an attempt waits for the isolate to reach stable state before rescheduling.                                                                                                                                                                                                                                                                                                                                                                                              |
| `noProgressTimeoutMs`    | `300_000` (5 min) | Primary stuck-turn bound: max time without forward progress before sealing. **Resets on every progress-bearing attempt.**                                                                                                                                                                                                                                                                                                                                                         |
| `maxRecoveryWork`        | `10000`           | Runaway-loop guard: max recovery work since the incident opened before a still-progressing turn is sealed (`work_budget_exceeded`), counted in units of ten stored stream chunks (see [Recovery work units](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#recovery-work-units)). A generous finite backstop so a turn that keeps emitting content but never converges cannot loop forever. Raise it, or set `Infinity`, for a very long agentic turn. |
| `maxInterruptedAttempts` | `5`               | How many of one turn's attempts may be interrupted (their isolate died before they finished, for example a memory-limit reset or a deploy) before recovery seals with `interrupted_attempts_exceeded`. The original turn counts. Progress never resets it. Replaces `maxOomRetries`, which is still read as `maxOomRetries + 1`.                                                                                                                                                  |
| `shouldKeepRecovering`   | —                 | Caller policy consulted from the second attempt onward. Return `false` to stop recovery. The hook point for a token/cost budget (`ctx.work` counts stored chunks, not tokens).                                                                                                                                                                                                                                                                                                    |
| `terminalMessage`        | generic message   | Message shown to the user when recovery is given up on.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `onExhausted`            | —                 | Called once when recovery is given up on. Inspect `ctx.reason`.                                                                                                                                                                                                                                                                                                                                                                                                                   |

`ctx.reason` on the exhausted hook is one of: `no_progress_timeout` (stuck), `max_attempts_exceeded` (no-progress alarm loop), `work_budget_exceeded` (runaway), `interrupted_attempts_exceeded` (the turn's attempts kept dying, for example to memory-limit resets), `out_of_memory` (sealed by the alarm memory-limit breaker), `recovery_aborted` (your `shouldKeepRecovering` returned `false`), or `stable_timeout` (extreme churn). See [`chat-agents.md`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#stream-recovery) for the full shared reference — Think and `@cloudflare/ai-chat` use the same recovery configuration.

> **Out-of-memory crash loops.** A turn that exceeds the 128 MB limit on every run is sealed by `maxInterruptedAttempts`: the next isolate counts each run that died before re-running it, because the isolate that hit the limit cannot write anything. The alarm boundary also stops the platform from retrying the alarm in a tight loop and emits an `alarm:memory_limit_reset` event; its `maxAlarmMemoryLimitStrikes` counter (a base `Agent` static option, default `3`) only advances while storage still accepts writes. None of this shrinks the working set: a turn that no longer fits in 128 MB needs a smaller context.

---

## Stability Detection

Think provides methods to check if the agent is in a stable state — no pending tool results, no pending approvals, no active turns.

### hasPendingInteraction

```typescript
protected hasPendingInteraction(): boolean
```

Returns `true` if any assistant message has pending tool calls (tools without results or pending approvals).

### waitUntilStable

```typescript
protected async waitUntilStable(options?: { timeout?: number }): Promise<boolean>
```

Returns a promise that resolves to `true` when the agent reaches a stable state, or `false` if the timeout is exceeded.

```typescript
const stable = await this.waitUntilStable({ timeout: 30_000 });
if (stable) {
  await this.saveMessages([
    {
      id: crypto.randomUUID(),
      role: "user",
      parts: [{ type: "text", text: "Now that you are done, summarize." }]
    }
  ]);
}
```
