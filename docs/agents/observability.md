# Observability

Agents emit structured events for every significant operation — RPC calls, state changes, schedule execution, workflow transitions, MCP connections, and more. These events are published to [diagnostics channels](https://developers.cloudflare.com/workers/runtime-apis/nodejs/diagnostics-channel/) and are silent by default (zero overhead when nobody is listening).

## Event structure

Every event has these fields:

```ts
{
  type: "rpc",                        // what happened
  agent: "MyAgent",                   // which agent class emitted it
  name: "user-123",                   // which agent instance (Durable Object name)
  payload: { method: "getWeather" },  // details
  timestamp: 1758005142787            // when (ms since epoch)
}
```

`agent` and `name` identify the source agent — `agent` is the class name and `name` is the Durable Object instance name.

## Channels

Events are routed to named channels based on their type:

| Channel             | Event types                                                                                                                                                              | Description                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `agents:state`      | `state:update`                                                                                                                                                           | State sync events                                                      |
| `agents:rpc`        | `rpc`, `rpc:error`                                                                                                                                                       | RPC method calls and failures                                          |
| `agents:message`    | `message:request`, `message:response`, `message:clear`, `message:cancel`, `message:error`, `tool:result`, `tool:approval`                                                | Chat message and tool lifecycle                                        |
| `agents:chat`       | `chat:request:failed`, `chat:recovery:*`, `chat:stream:stalled`, `chat:context:compacted`, `chat:continuation:dropped`                                                   | Chat request, recovery, stream-stall, and context-compaction lifecycle |
| `agents:transcript` | `chat:transcript:repaired`                                                                                                                                               | Transcript repair events                                               |
| `agents:fiber`      | `fiber:run:*`, `fiber:recovery:*`                                                                                                                                        | Durable fiber lifecycle                                                |
| `agents:agent_tool` | `agent_tool:recovery:*`                                                                                                                                                  | Parent/child agent-tool recovery                                       |
| `agents:schedule`   | `schedule:create`, `schedule:execute`, `schedule:cancel`, `schedule:retry`, `schedule:error`, `schedule:duplicate_warning`, `queue:create`, `queue:retry`, `queue:error` | Scheduled and queued task lifecycle                                    |
| `agents:lifecycle`  | `connect`, `disconnect`, `destroy`                                                                                                                                       | Agent connection and teardown                                          |
| `agents:workflow`   | `workflow:start`, `workflow:event`, `workflow:approved`, `workflow:rejected`, `workflow:terminated`, `workflow:paused`, `workflow:resumed`, `workflow:restarted`         | Workflow state transitions                                             |
| `agents:mcp`        | `mcp:client:preconnect`, `mcp:client:connect`, `mcp:client:authorize`, `mcp:client:discover`, `mcp:client:close`                                                         | MCP client operations                                                  |
| `agents:email`      | `email:receive`, `email:reply`                                                                                                                                           | Email processing                                                       |

## Subscribing to events

### Typed subscribe helper

The `subscribe()` function from `agents/observability` provides type-safe access to events on a specific channel:

```ts
import { subscribe } from "agents/observability";

const unsub = subscribe("rpc", (event) => {
  if (event.type === "rpc") {
    console.log(`RPC call: ${event.payload.method}`);
  }
  if (event.type === "rpc:error") {
    console.error(
      `RPC failed: ${event.payload.method} — ${event.payload.error}`
    );
  }
});

// Clean up when done
unsub();
```

The callback is fully typed — `event` is narrowed to only the event types that flow through that channel.

The typed helper uses camelCase keys, so agent-tool recovery is `subscribe("agentTool", ...)`. Raw diagnostics channel subscribers should use the emitted channel name, `agents:agent_tool`.

### Raw diagnostics_channel

You can also subscribe directly using the Node.js API:

```ts
import { subscribe } from "node:diagnostics_channel";

subscribe("agents:schedule", (event) => {
  console.log(event);
});
```

## Tail Workers (production)

In production, all diagnostics channel messages are automatically forwarded to [Tail Workers](https://developers.cloudflare.com/workers/observability/tail-workers/). No subscription code is needed in the agent itself — attach a Tail Worker and access events via `event.diagnosticsChannelEvents`:

```ts
export default {
  async tail(events) {
    for (const event of events) {
      for (const msg of event.diagnosticsChannelEvents) {
        // msg.channel is "agents:rpc", "agents:workflow", etc.
        // msg.message is the typed event payload
        console.log(msg.timestamp, msg.channel, msg.message);
      }
    }
  }
};
```

This gives you structured, filterable observability in production with zero overhead in the agent hot path.

## Custom observability

You can override the default implementation by providing your own `Observability` interface:

```ts
import { Agent } from "agents";
import type { Observability } from "agents/observability";

const myObservability: Observability = {
  emit(event) {
    // Send to your logging service, filter events, etc.
    if (event.type === "rpc:error") {
      myLogger.error(event.payload.method, event.payload.error);
    }
  }
};

class MyAgent extends Agent {
  override observability = myObservability;
}
```

Set `observability` to `undefined` to disable all event emission:

```ts
class MyAgent extends Agent {
  override observability = undefined;
}
```

## Event reference

### RPC events

| Type        | Payload                  | When                            |
| ----------- | ------------------------ | ------------------------------- |
| `rpc`       | `{ method, streaming? }` | A `@callable` method is invoked |
| `rpc:error` | `{ method, error }`      | A `@callable` method throws     |

### State events

| Type           | Payload | When                   |
| -------------- | ------- | ---------------------- |
| `state:update` | `{}`    | `setState()` is called |

### Message and tool events (`AIChatAgent`)

These events are emitted by `AIChatAgent` from `@cloudflare/ai-chat`. They track the chat message lifecycle, including client-side tool interactions.

| Type               | Payload                    | When                                |
| ------------------ | -------------------------- | ----------------------------------- |
| `message:request`  | `{}`                       | A chat message is received          |
| `message:response` | `{}`                       | A chat response stream completes    |
| `message:clear`    | `{}`                       | Chat history is cleared             |
| `message:cancel`   | `{ requestId }`            | A streaming request is cancelled    |
| `message:error`    | `{ error }`                | A chat stream fails                 |
| `tool:result`      | `{ toolCallId, toolName }` | A client tool result is received    |
| `tool:approval`    | `{ toolCallId, approved }` | A tool call is approved or rejected |

### Chat recovery events

| Type                      | Payload                                                                  | When                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat:request:failed`     | `{ requestId?, stage, messagesPersisted?, error }`                       | A Think chat request fails while parsing, persisting, running, or streaming. `AIChatAgent` emits it when a reply's stream fails                                                                                                                                  |
| `chat:recovery:detected`  | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind }`          | An interrupted chat fiber is first observed                                                                                                                                                                                                                      |
| `chat:recovery:attempt`   | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind }`          | The framework begins a recovery attempt                                                                                                                                                                                                                          |
| `chat:recovery:scheduled` | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind }`          | A retry or continuation callback is scheduled                                                                                                                                                                                                                    |
| `chat:recovery:completed` | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind }`          | Recovery completed successfully                                                                                                                                                                                                                                  |
| `chat:recovery:skipped`   | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind, reason? }` | Recovery was skipped because the conversation changed or was no longer recoverable                                                                                                                                                                               |
| `chat:recovery:failed`    | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind, reason? }` | Recovery ran but failed                                                                                                                                                                                                                                          |
| `chat:recovery:exhausted` | `{ incidentId, requestId, attempt, maxAttempts, recoveryKind, reason }`  | Recovery exceeded its configured attempt budget                                                                                                                                                                                                                  |
| `chat:stream:stalled`     | `{ requestId, timeoutMs }`                                               | The inactivity watchdog fired — no stream chunk arrived within `chatStreamStallTimeoutMs`. The turn then routes into bounded recovery; look for `chat:recovery:*`. See [Think configuration](https://github.com/cloudflare/agents/blob/main/docs/think/index.md) |

`recoveryKind` is `"retry"` when recovery replays an unanswered user turn and `"continue"` when it continues a partial assistant turn.

### Chat context events

| Type                        | Payload                                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat:context:compacted`    | `{ reason, shortened, requestId?, attempt? }` | Think compacted the session to handle a context-window overflow. `reason` is `"proactive"` (the `contextOverflow.proactive` guard fired before a step) or `"reactive"` (`contextOverflow.reactive` fired after an overflow). `shortened` is whether compaction actually reduced history — `false` means a retry would overflow again. See [Context-window overflow recovery](https://github.com/cloudflare/agents/blob/main/docs/think/index.md#context-window-overflow-recovery).                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `chat:continuation:dropped` | `{ requestId, reason, stoppedRequestId? }`    | `AIChatAgent` or Think dropped an auto-continuation: a tool result or approval scheduled it, and it will not run. `reason` is `"answered"` (the reply it would continue already has its answer), `"moved_on"` (a newer message follows that reply), `"stopped"` (it was stopped before it ran) or `"awaiting_client"` (the reply still waits on a client for another tool result or an approval). `requestId` is the continuation's own id, or `null` for a result a stop dropped before it had a continuation. `stoppedRequestId` is the turn whose stop dropped it, when the stop was of a turn. The tool result stays in the transcript. Think's continuation after a durable pause is approved or rejected (`approveExecution`, `rejectExecution`) is never dropped as `"answered"` or `"moved_on"`: those two reasons are for client tool results, and a person's decision always gets its reply. |

### Transcript events

| Type                       | Payload                                                                                                      | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat:transcript:repaired` | `{ requestId?, removedToolCalls, normalizedInputs, toolCallIds?, removedReasoningParts?, removedMessages? }` | Think repairs a persisted transcript before sending it to the provider. `removedToolCalls` counts orphaned tool calls healed (preserved as errored results, not deleted); it also fires if an incomplete tool call survives repair and is dropped by the `ignoreIncompleteToolCalls` backstop. `normalizedInputs` counts stringified/missing tool inputs that were repaired. `removedReasoningParts` counts reasoning parts removed from the end of assistant messages. `removedMessages` holds each assistant message removed because it held nothing without that reasoning, as it was stored. |

### Fiber events

| Type                      | Payload                                                                | When                                 |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------------------ |
| `fiber:run:started`       | `{ fiberId, fiberName, managed? }`                                     | A durable fiber starts               |
| `fiber:run:completed`     | `{ fiberId, fiberName, managed?, elapsedMs? }`                         | A durable fiber completes            |
| `fiber:run:failed`        | `{ fiberId, fiberName, managed?, error, elapsedMs? }`                  | A durable fiber throws               |
| `fiber:run:interrupted`   | `{ fiberId, fiberName, managed?, recoveryReason, elapsedMs? }`         | Startup finds an interrupted fiber   |
| `fiber:recovery:detected` | `{ fiberId, fiberName, managed?, recoveryReason, elapsedMs? }`         | Recovery sees an interrupted fiber   |
| `fiber:recovery:attempt`  | `{ fiberId, fiberName, managed?, recoveryReason }`                     | A recovery hook starts               |
| `fiber:recovery:handled`  | `{ fiberId, fiberName, managed?, recoveryReason, status, elapsedMs? }` | Recovery handling completes          |
| `fiber:recovery:skipped`  | `{ fiberId, fiberName, managed?, reason, elapsedMs? }`                 | A recovery scan skips remaining work |
| `fiber:recovery:failed`   | `{ fiberId, fiberName, managed?, error, reason?, elapsedMs? }`         | A recovery hook fails                |

### Agent-tool recovery events

| Type                           | Payload                                             | When                                                         |
| ------------------------------ | --------------------------------------------------- | ------------------------------------------------------------ |
| `agent_tool:recovery:begin`    | `{ runCount, totalTimeoutMs? }`                     | Parent recovery starts scanning stale agent-tool runs        |
| `agent_tool:recovery:row`      | `{ runId, agentType, status, reason?, elapsedMs? }` | One stale run is reconciled                                  |
| `agent_tool:recovery:deadline` | `{ runId, agentType, elapsedMs? }`                  | Total recovery deadline is exhausted before inspecting a row |
| `agent_tool:recovery:complete` | `{ runCount, elapsedMs? }`                          | Parent recovery finishes scanning rows                       |
| `agent_tool:recovery:failed`   | `{ error }`                                         | Parent recovery fails unexpectedly                           |

### Schedule and queue events

| Type                         | Payload                                  | When                                         |
| ---------------------------- | ---------------------------------------- | -------------------------------------------- |
| `schedule:create`            | `{ callback, id }`                       | A schedule is created                        |
| `schedule:execute`           | `{ callback, id }`                       | A scheduled callback starts                  |
| `schedule:cancel`            | `{ callback, id }`                       | A schedule is cancelled                      |
| `schedule:retry`             | `{ callback, id, attempt, maxAttempts }` | A scheduled callback is retried              |
| `schedule:error`             | `{ callback, id, error, attempts }`      | A scheduled callback fails after all retries |
| `schedule:duplicate_warning` | `{ callback, count, type }`              | Duplicate schedules detected for a callback  |
| `queue:create`               | `{ callback, id }`                       | A task is enqueued                           |
| `queue:retry`                | `{ callback, id, attempt, maxAttempts }` | A queued callback is retried                 |
| `queue:error`                | `{ callback, id, error, attempts }`      | A queued callback fails after all retries    |

### Lifecycle events

| Type         | Payload                          | When                                  |
| ------------ | -------------------------------- | ------------------------------------- |
| `connect`    | `{ connectionId }`               | A WebSocket connection is established |
| `disconnect` | `{ connectionId, code, reason }` | A WebSocket connection is closed      |
| `destroy`    | `{}`                             | The agent is destroyed                |

### Workflow events

| Type                  | Payload                         | When                           |
| --------------------- | ------------------------------- | ------------------------------ |
| `workflow:start`      | `{ workflowId, workflowName? }` | A workflow instance is started |
| `workflow:event`      | `{ workflowId, eventType? }`    | An event is sent to a workflow |
| `workflow:approved`   | `{ workflowId, reason? }`       | A workflow is approved         |
| `workflow:rejected`   | `{ workflowId, reason? }`       | A workflow is rejected         |
| `workflow:terminated` | `{ workflowId, workflowName? }` | A workflow is terminated       |
| `workflow:paused`     | `{ workflowId, workflowName? }` | A workflow is paused           |
| `workflow:resumed`    | `{ workflowId, workflowName? }` | A workflow is resumed          |
| `workflow:restarted`  | `{ workflowId, workflowName? }` | A workflow is restarted        |

### MCP events

| Type                    | Payload                                      | When                                                                               |
| ----------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `mcp:client:preconnect` | `{ serverId }`                               | Before connecting to an MCP server                                                 |
| `mcp:client:connect`    | `{ url, transport, state, error? }`          | An MCP connection attempt completes or fails                                       |
| `mcp:client:authorize`  | `{ serverId, authUrl, clientId? }`           | An MCP OAuth flow begins                                                           |
| `mcp:client:discover`   | `{ url?, state?, error?, capability? }`      | MCP capability discovery succeeds or fails                                         |
| `mcp:client:close`      | `{ url, transport?, state, error?, phase? }` | An MCP connection is closed (`phase` is `"terminate-session"` or `"client-close"`) |

### Email events

| Type            | Payload                  | When                  |
| --------------- | ------------------------ | --------------------- |
| `email:receive` | `{ from, to, subject? }` | An email is received  |
| `email:reply`   | `{ from, to, subject? }` | A reply email is sent |

## Agent initialization span

When Worker traces are enabled, every `Agent` constructor runs its setup —
method wrapping, schema creation, and MCP client manager initialization —
inside an `agent_initialization` span. Constructor-time child spans group under
this one stable parent instead of appearing as top-level clutter. The span
carries `cloudflare.agents.agent.name` (the agent class),
`cloudflare.agents.agent.id` (the named instance, omitted when the name is not
yet readable during construction), and `cloudflare.agents.operation.name`
(`agent_initialization`). Like the rest of the tracing in this package, it is a
no-op when the runtime has no native tracing capability.

## AI SDK tracing

For the `cloudflare.config.ts` settings, integration examples, and dashboard verification, see [Trace your first agent turn](./getting-started-with-tracing.md).

`agents/observability/ai` records GenAI spans for the Vercel AI SDK and sends
them through the `otlp` binding. It projects the current
[OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai).
Spans carry their own start and end times, so a stream that ends after the
response is one complete span. To move an existing application to this
configuration, refer to [Migrating AI SDK tracing to the OTLP binding](./migration-to-otlp-tracing.md).

**OTLP records content by default.** Messages, system instructions, tool payloads and errors can contain sensitive data. Set `content: false` for metadata only. Native tracing without an exporter continues to exclude content by default.

Every surface that accepts `tracing` — `Think`, `AIChatAgent`, `wrapAISDK` and
`cloudflareTelemetry` — accepts either a configuration object with an explicit
`exporter`, or an `otlpTracing()` instance from `agents/observability`:

```ts
import { otlpTracing } from "agents/observability";

// A configuration object: pass it where tracing is accepted.
const config = { exporter: env.OTLP };

// Or create the tracing yourself, for example to flush it in a plain Worker.
const tracing = otlpTracing({ exporter: env.OTLP });
```

The SDK does not discover a binding. `exporter` is always required: pass the
`otlp` binding (`env.OTLP`) or anything with its `ingest()`, such as
`memoryExporter()` from `agents/observability` in tests. Configuration objects
are cached by identity, so pass the same object when wiring more than one
surface; a copy or a new object creates a separate tracing. `otlpTracing`
returns `{ tracer, flush() }`. `onError` receives tracing's own warnings, such
as a failed export; the default writes a JSON line on `console.warn`. Tracing
never fails the instrumented work; a failed export is reported and dropped, not
retried.

Inside an Agent, spans that end during a request, RPC call or alarm are flushed
under the agent's `ctx.waitUntil` automatically. Outside an Agent, call
`ctx.waitUntil(tracing.flush())` after the work that ends them. A plain Worker
that needs to flush must create an `otlpTracing()` instance itself, because a
configuration object passed to `wrapAISDK` or `cloudflareTelemetry` has no
`flush()` handle.

The tracing configuration accepts these content
options: `content`, `messages`, `systemInstructions`, `tools`, `toolCalls` and
`errors`. Each is a `boolean` or a function returning a
boolean, read as spans are written; a callback that throws records nothing for
that category. `messages` records model input and output messages on `chat`
spans. `systemInstructions` records each request’s instructions on its `chat`
span, so changes between model calls are visible within a turn.
`errors` includes error text in failed OTLP span statuses. Both can contain
sensitive information. `tools` records tool definitions, including descriptions and parameter
schemas. With `tools: false`, definitions include only type and name. Tool calls always record their
tool name. `toolCalls` records tool arguments and results on `execute_tool`
spans. `content` sets every category that is not set on its own. Precedence for
a category is its own option, then `content`, then
the legacy `storeMessages` or `storeTools` option where one exists, then
`true` for OTLP. The legacy `storeTools` option maps only to `toolCalls`, not to
`tools`.

To trace direct AI SDK calls, pass `tracing` to `wrapAISDK`:

```ts
import * as ai from "ai";
import { wrapAISDK } from "agents/observability/ai";

const { generateText, streamText } = wrapAISDK(ai, {
  tracing: { exporter: env.OTLP }
});
```

`wrapAISDK` supports AI SDK v6 and v7. Without `tracing`, it keeps writing
Workers custom spans as before; those GenAI custom spans no longer reach the
agent traces view.

On AI SDK v7, you can use the `cloudflareTelemetry()` Telemetry integration
instead of wrapping the namespace. Register it globally, or pass it in a call's
`telemetry.integrations` array:

```ts
import { registerTelemetry } from "ai";
import { cloudflareTelemetry } from "agents/observability/ai";

registerTelemetry(
  cloudflareTelemetry({
    tracing: { exporter: env.OTLP }
  })
);
```

`cloudflareTelemetry` accepts the same `tracing` values and content options.
Its legacy `storeMessages` and `storeTools` options are still accepted as
fallbacks.

To trace an `AIChatAgent` or `Think` agent's turns, set its `tracing` property:

```ts
import { AIChatAgent } from "@cloudflare/ai-chat";

class ChatAgent extends AIChatAgent<Env> {
  tracing = { exporter: this.env.OTLP };
}
```

`Think` has the same `tracing` property. Without `tracing`, their GenAI spans
are Workers custom spans as before and do not reach the agent traces view. When
`onChatMessage` calls `wrapAISDK`, pass the same `tracing` value (the same
configuration object or the same `otlpTracing()` instance) so the wrapped call
joins the turn's span.

Agent spans are in their own trace, separate from the Worker's. With Workers
tracing on, each root span also has an anchor span in the Worker's trace, with
the same name and a span link to the OTLP span, when the runtime supports span
links.

A Think turn gets an `invoke_agent {agent class}` operation span, `chat {model}`
model spans, and `execute_tool {tool}` spans. By default, Think supplies its durable
identity: `gen_ai.agent.name` is the class name, `gen_ai.agent.id` is the named
instance, and `gen_ai.conversation.id` is the opaque Durable Object ID. Set
`agentName`, `agentId` or `conversationId` on `tracing` to change individual
defaults. `beforeTurn` can override `functionId` or the corresponding
metadata fields for applications with a different identity model. Payload
storage is on by default with OTLP. Set `content: false` to disable it.
Think's legacy `storeMessages` and `storeTools` fields are still accepted
as fallbacks, and `storeTools` maps only to `toolCalls`. These are wrapper
settings, not span attributes.

To list traces in the Agents dashboard and the agent traces API, enable agent
tracing for your account in [Observability settings](https://dash.cloudflare.com?to=/:account/observability/settings).
Declare the OTLP binding with `bindings.otlp()` in `cloudflare.config.ts` and
pass it to your integration as the exporter. You do not need a per-Worker
Agents setting.

### What an `AIChatAgent` trace shows

Each call of `onChatMessage` is an `invoke_agent` span named for your class by default.
It opens before the call and ends when the reply's stream ends. It carries
`gen_ai.agent.name`, `gen_ai.agent.id`, `gen_ai.conversation.id` and the turn's
`cloudflare.agents.turn.*` attributes. Both IDs default to the instance name.
Set `agentName`, `agentId` or `conversationId` on `tracing` to override them. A stop
ends it at the stop, marked `cloudflare.agents.canceled`. A turn recovered
after a reset has one span for each attempt.

With `tracing`, the GenAI spans are OTLP spans with explicit start and end
times: a stopped turn ends at the stop, marked `cloudflare.agents.canceled`,
and a stream that ends after the response is one complete span. Without
`tracing`, in an agent that is not a sub-agent, the spans of a turn that is
stopped, or that another message arrives during, reach an exporter with their
names only, as on the previous release.

When `onChatMessage` calls `wrapAISDK`'s `streamText` or `generateText`, that
call joins this span: its model, usage and finish reason are written on it, and
the wrapped call opens no `invoke_agent` span of its own. Pass the same
`tracing` value (the same configuration object or the same `otlpTracing()`
instance) to `wrapAISDK` for the call's `chat` and `execute_tool` spans to be
children of this span in the agent trace.

The turn's other work is grouped under spans that are not GenAI operations.
Each carries `cloudflare.agents.component` set to `ai_chat`.

- `chat_interaction` covers accepting a request from a client. When the
  request joins waiting messages into one, `merge_queued_messages` is under it.
- `chat_turn` covers one attempt of the turn. Under it, in order:
  `persist_incoming_messages`, `prepare_chat_context` (the wait for MCP
  connections), `repair_interrupted_tools` (only when a tool call left
  unfinished is settled), the `invoke_agent` span, and `persist_chat_result`
  (storing the finished reply).

### What a Think trace shows

With `tracing`, Think records one `invoke_agent` span per turn, with `chat` and
`execute_tool` children. If Think retries a turn or resumes it after a reset,
it keeps the same trace ID, span ID and start time. The span covers the wait
between attempts and includes usage reported by completed model calls.
Answering an approval or explicitly continuing a reply starts a new turn
with its own trace. Without `tracing`, each attempt gets its own native span.

Think does not create separate spans for startup, submission, preparation
or message storage. The operation carries
`cloudflare.agents.turn.*` attributes and, when tools ran,
`cloudflare.agents.tool.count`. It sums the model calls' reported token
details (`gen_ai.usage.cache_creation.input_tokens`,
`gen_ai.usage.cache_read.input_tokens` and
`gen_ai.usage.reasoning.output_tokens`). A stopped turn's span ends at the stop.

### Limits of a chat trace

These limits describe the native custom spans the agent records when `tracing`
is not set. With `tracing`, the GenAI spans are OTLP spans: they keep their
attributes and are not marked `cloudflare.agents.span.truncated`, and a stopped
turn's `invoke_agent` span is exported with `cloudflare.agents.canceled`. The
grouping spans specific to `AIChatAgent` remain native custom spans.

- **The tree of a turn.** On `AIChatAgent`, a request from a client gives
  `chat_interaction`, with `chat_turn` under it and the turn's other spans
  under `chat_turn`.
- **A turn cut at a root.** Without `tracing`, in an agent that is not a
  sub-agent, a later message from a client (such as a stop, or a request from a
  second tab) cuts the running turn's spans: they reach an exporter with their
  names only. On `AIChatAgent`, the turn has no `persist_chat_result` span. A stopped
  `AIChatAgent` turn at a root is not listed in the Agents pages of the
  dashboard. In a sub-agent the same turns are exported whole, with the turn's
  attributes, and a stopped turn is marked `cloudflare.agents.canceled`.
- **`chat_turn` at a root.** On an `AIChatAgent` that is not a sub-agent, the
  `chat_turn` of a turn that starts as a client's request is accepted ends at
  that acceptance, and is marked `cloudflare.agents.span.truncated` = `true`.
  Its `invoke_agent` child runs on and keeps its attributes. The `chat_turn` of
  a continuation is not truncated.

### AI SDK v6 and v7

Create the tracing, wrap the SDK namespace, and call the wrapped functions. In
a plain Worker, create the tracing yourself so you can flush it:

```ts
import * as ai from "ai";
import { otlpTracing } from "agents/observability";
import { wrapAISDK } from "agents/observability/ai";

const tracing = otlpTracing({ exporter: env.OTLP });
const { generateText, streamText } = wrapAISDK(ai, { tracing });

// After the work that ends spans, in a plain Worker:
ctx.waitUntil(tracing.flush());
```

Inside an Agent, you can pass a configuration object such as
`{ exporter: this.env.OTLP }` directly instead; it flushes under
`ctx.waitUntil` automatically.

`wrapAISDK` supports AI SDK v6 and v7. It instruments `generateText`,
`streamText`, `generateObject`, and `streamObject`. You do not need to register
a telemetry integration for Agents tracing on AI SDK v7 when you use
`wrapAISDK`.

Span names use `{operation} {target}` and fall back to the bare operation past
64 UTF-8 bytes; the full target remains on its semantic attribute. A model
object is wrapped with the SDK's `wrapLanguageModel` helper, so provider work is
a `chat {model}` child of the `invoke_agent {agent}` operation span. Tool
execution is wrapped as `execute_tool {tool}`. Approval lifecycle segments
appear as bounded `tool_approval {tool}` children of an `execute_tool {tool}`
span, correlated by `gen_ai.tool.call.id` and carrying
`cloudflare.agents.tool.approval.state` (`requested`, `approved`, or `denied`).
They never remain open while waiting for a human across invocations. Stream
spans close on completion, cancellation, an in-band error, or early consumer
return. Async-generator tools stay open until iteration ends.

OTLP records all five categories by default. Set `content: false` to disable
them together, or exclude specific categories. For example, to keep messages,
tool definitions and tool payloads but exclude system instructions and error text:

```ts
const traced = wrapAISDK(ai, {
  tracing: {
    exporter: env.OTLP,
    systemInstructions: false,
    errors: false
  }
});
```

The JSON follows the OpenTelemetry GenAI schemas: messages use `{ role, parts }`,
text and reasoning parts use `{ type, content }`, tool parts use `tool_call` /
`tool_call_response`, and every output message includes `finish_reason`.

When a gateway-backed provider exposes its AI Gateway log ID through response
headers, provider metadata, or the Workers AI binding, the corresponding
`chat` span includes `cloudflare.ai_gateway.log.id`. The attribute is omitted
when no actual response exposes an ID; the wrapper does not infer one or make an
extra request.

### Identity

Set identity once on the tracing configuration or `otlpTracing()` instance
you pass to `wrapAISDK`, `cloudflareTelemetry`, Think or `AIChatAgent`:

```ts
const tracing = otlpTracing({
  exporter: env.OTLP,
  agentName: "booking-agent",
  agentId: "asst_123",
  conversationId: session.id
});
const { generateText } = wrapAISDK(ai, { tracing });
```

All three fields are optional. `agentName` names a kind of agent, `agentId`
identifies an instance and `conversationId` groups related calls. Each field
is resolved independently: per-call identity overrides the configured value,
which overrides the host default. The defaults apply to model and tool spans
as well as the operation. For a stateless call, omit `conversationId`. Do not
share a fixed conversation ID across unrelated requests.

The AI SDK's canonical OpenTelemetry integration maps `functionId` to
`gen_ai.agent.name`. For direct `wrapAISDK` calls, `functionId` should therefore
be a low-cardinality logical agent name, not a request, user, session, or
Durable Object identifier. In v6, the other identity values are read from
`experimental_telemetry.metadata`; an explicit `agentName` takes precedence
over `functionId`.

Think sets all three fields automatically on every inference:

```text
gen_ai.agent.name      = this.constructor.name
gen_ai.agent.id        = this.name
gen_ai.conversation.id = this.ctx.id.toString()
```

When an AI SDK call joins an `AIChatAgent` turn, its model and tool spans
inherit the turn's agent name, agent ID and conversation ID unless the call
supplies its own values. The Agents overview aggregates model calls, so
identity on the root span alone is not enough.

To override defaults for one call in AI SDK v6:

```ts
await generateText({
  model,
  prompt: "...",
  experimental_telemetry: {
    functionId: "booking-agent",
    metadata: {
      // Stable agent resource/instance identifier.
      agentId: "asst_123",
      agentVersion: "2026-07-01",
      conversationId: "conversation-123"
    }
  }
});
```

AI SDK v7 has no telemetry metadata bag. Put per-call identity in
`runtimeContext` and explicitly include those fields:

```ts
await generateText({
  model,
  prompt: "...",
  runtimeContext: {
    agentId: "asst_123",
    conversationId: "conversation-123"
  },
  telemetry: {
    functionId: "booking-agent",
    includeRuntimeContext: {
      agentId: true,
      conversationId: true
    }
  }
});
```

### Emitted data

| Standard attributes                                                                | Source and scope                                                                             |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `gen_ai.operation.name`                                                            | `invoke_agent`, `chat`, or `execute_tool` on every span                                      |
| `gen_ai.agent.id`, `gen_ai.agent.name`, `gen_ai.agent.version`                     | Explicit operation identity; Think defaults ID and name, but not version                     |
| `gen_ai.conversation.id`                                                           | Explicit operation conversation; Think defaults to its opaque Durable Object ID              |
| `gen_ai.provider.name`                                                             | Normalized provider on operation/model spans when known                                      |
| `gen_ai.output.type`                                                               | Requested `text` or `json` output on operation/model spans                                   |
| `gen_ai.request.model`                                                             | Requested model when known                                                                   |
| `gen_ai.request.frequency_penalty`, `gen_ai.request.presence_penalty`              | Numeric request settings when supplied                                                       |
| `gen_ai.request.max_tokens`, `gen_ai.request.seed`, `gen_ai.request.top_k`         | Integer request settings when supplied                                                       |
| `gen_ai.request.stream`                                                            | `true` on streaming operations; omitted otherwise                                            |
| `gen_ai.request.temperature`, `gen_ai.request.top_p`                               | Numeric request settings when supplied                                                       |
| `gen_ai.response.id`, `gen_ai.response.model`                                      | Model-call response metadata when actually reported; never inferred from the requested model |
| `gen_ai.response.time_to_first_chunk`                                              | Model-call streaming latency in seconds                                                      |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`                          | Aggregate usage on operations and per-call usage on model spans                              |
| `gen_ai.usage.cache_creation.input_tokens`, `gen_ai.usage.cache_read.input_tokens` | Provider cache usage when reported                                                           |
| `gen_ai.usage.reasoning.output_tokens`                                             | Reasoning output usage when reported                                                         |
| `gen_ai.tool.name`, `gen_ai.tool.type`, `gen_ai.tool.call.id`                      | Tool identity; call ID also correlates approval lifecycle segments                           |
| `cloudflare.agents.tool.approval.state`                                            | Approval lifecycle segment: `requested`, `approved`, or `denied`                             |
| `gen_ai.input.messages`, `gen_ai.output.messages`                                  | OTel-schema model messages on `chat`, including tool parts and output finish reasons         |
| `gen_ai.system_instructions`                                                       | system instruction text parts on `chat`                                                      |
| `gen_ai.tool.definitions`                                                          | full tool definitions on `chat`                                                              |
| `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`                            | tool arguments/results on `execute_tool`                                                     |
| `user.id`                                                                          | Explicit v6 metadata key `user.id`                                                           |
| `error.type`                                                                       | Low-cardinality error class, independent of `errors`                                         |

The wrapper also emits a small vendor namespace where no standard equivalent
exists:

| Attribute                                                                               | Meaning                                                                 |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `cloudflare.ai_gateway.log.id`                                                          | AI Gateway log reference on `chat`, when exposed by the actual response |
| `cloudflare.agents.integration.name`                                                    | Instrumentation source (`ai-sdk`)                                       |
| `cloudflare.agents.operation.name`                                                      | Original SDK operation (`streamText`, `doStream`, `tool.execute`, etc.) |
| `cloudflare.agents.response.finish_reason`                                              | One finish reason as a scalar                                           |
| `cloudflare.agents.tool.count`                                                          | Precomputed tool-call count for dashboards                              |
| `cloudflare.agents.usage.total_tokens`                                                  | Provider total, or input plus output when both are known                |
| `cloudflare.agents.runtime_context.{key}`                                               | Explicitly included scalar runtime context                              |
| `cloudflare.agents.metadata.{key}`                                                      | Other scalar v6 telemetry metadata                                      |
| `cloudflare.agents.turn.{request_id,trigger,admission,channel,continuation,generation}` | Think turn context, from v6 metadata or v7 runtime context              |
| `cloudflare.agents.canceled`                                                            | Recognized cancellation, not a failure                                  |
| `cloudflare.agents.span.truncated`                                                      | Span closed by its invocation ending before the work finished           |

List-valued attributes such as `gen_ai.response.finish_reasons` are written as
lists on OTLP spans and as JSON strings on native custom spans, whose
`Span.setAttribute` accepts only a string, number, or boolean. Failures emit
`error.type`. Native spans on runtimes with `Span.setStatus()` (the 2026-10-26
release or later) set span status `error` without a description; OTLP spans
always set error status on failure. With `errors: true`, the OTLP status also
includes up to 500 characters of error text, not a stack trace. Cancellations
leave the status unset.

### MCP tool calls

When a tool calls an MCP server through `MCPClientManager` (`this.mcp` on an Agent), its `execute_tool` span also describes the MCP request. This applies to the tools from `this.mcp.getAITools()`, and to your own tools that call `this.mcp.callTool()`, with the AI SDK, Think and Pi. There is nothing to turn on, and no separate span for the request.

| Attribute                                                     | Meaning                                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `gen_ai.tool.type`                                            | `extension`, rather than `function`                                                                    |
| `mcp.method.name`                                             | `tools/call`                                                                                           |
| `mcp.protocol.version`, `mcp.session.id`                      | The negotiated protocol version, and the session when the transport has one                            |
| `jsonrpc.request.id`                                          | The request's JSON-RPC ID                                                                              |
| `server.address`, `server.port`, `network.*`                  | The server's host and port. Omitted for a server reached over RPC. The rest of its URL is not recorded |
| `cloudflare.mcp.tool.name`                                    | The tool's name on the server. `gen_ai.tool.name` is the name the model called                         |
| `cloudflare.mcp.server.name`, `cloudflare.mcp.server.version` | The name and version the server reports, which can differ from the name you gave `addMcpServer()`      |
| `cloudflare.mcp.client.name`, `cloudflare.mcp.client.version` | The name and version your agent reports to the server                                                  |
| `cloudflare.mcp.outcome`                                      | `success`, `tool_error`, `server_error`, `invalid_request`, `auth_failed` or `cancelled`               |
| `cloudflare.mcp.response.size`                                | Size of the result in bytes, as JSON                                                                   |
| `rpc.status_code`                                             | The JSON-RPC error code, when the server answered with an error                                        |

A tool from `getAITools()` whose result has `isError: true` fails its span with `error.type` set to `tool_error`. A tool of your own that handles the error itself does not fail its span, but `cloudflare.mcp.outcome` is still `tool_error`. When one tool makes several MCP calls, its span describes the first.

### Context and safety

With OTLP, `messages` excludes system and developer instructions, which
`systemInstructions` controls separately. With `toolCalls: false`, the SDK
omits tool arguments and results from both recorded messages and tool spans.
These settings cannot redact sensitive text repeated in other categories.
Native tracing with only legacy `storeMessages` retains the original prompt format.
When a content attribute exceeds its budget, the wrapper drops messages from
the middle, preserving the first messages and the newest tail, and records
omission markers when it cuts messages or tool definitions. OTLP spans fit
content to the span budget and write list attributes as lists; native custom
spans keep the 28 KiB per-attribute limit and scalar attributes. The tracing
content options follow the precedence described above, and legacy
`storeMessages`/`storeTools` map to `messages`/`toolCalls`. The flags themselves
are never written to telemetry metadata or spans.

The wrapper extracts instruction text from the effective prompt or the AI SDK's
separate instructions field. The same instructions are not copied into both
attributes. Tool schemas require `tools`. Set `errors: false` to omit error
descriptions from OTLP status and typed tool errors from recorded messages.
These options cannot remove sensitive text that the model repeats in a reply.
Request headers and provider options are not recorded. The optional AI Gateway
reference is a bounded opaque log ID; response headers and provider metadata
themselves are not recorded. Metadata and context values must be scalar; objects
and arrays are dropped.

For v6, only `experimental_context` exists. Configure its allowlist on the
wrapper:

```ts
const traced = wrapAISDK(ai, {
  includeRuntimeContext: ["requestId", "tenantId"]
});

await traced.generateText({
  model,
  prompt: "Will I need an umbrella?",
  experimental_context: {
    requestId: "req-123",
    tenantId: "tenant-42"
  }
});
```

For v7, put application context in `runtimeContext` and select telemetry-visible
keys with the AI SDK's boolean-map allowlist:

```ts
await generateText({
  model,
  prompt: "Will I need an umbrella?",
  runtimeContext: { requestId: "req-123", tenantId: "tenant-42" },
  telemetry: {
    includeRuntimeContext: {
      requestId: true,
      tenantId: true
    }
  }
});
```

Do not include tokens, credentials, user input, or other secrets. Context
filtering reduces accidental exposure; it is not a security boundary.

## Pi tracing

`agents/observability/pi` traces a [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) `Harness` as [OpenTelemetry GenAI spans](https://opentelemetry.io/docs/specs/semconv/gen-ai/), built from Pi's own telemetry, and sends them to an OTLP sink such as the `otlp` binding. It is experimental. With `PiHarness`, set its `tracing` option instead (refer to [Trace runs](./harnesses/pi.md#trace-runs)): the harness fills in the identity and flushes for you. Pi's tracing options are unchanged by the AI SDK tracing migration; refer to [Migrating AI SDK tracing to the OTLP binding](./migration-to-otlp-tracing-pi.md).

To trace a `Harness` you open yourself, pass its options through `instrument` and flush after the work:

```ts
import { piTracing } from "agents/observability/pi";

const tracing = piTracing({
  exporter: env.OTLP,
  agentId: this.ctx.id.toString()
});

const harness = await Harness.open(
  storage,
  tracing.instrument({ models, registry }),
  context
);
tracing.observe(harness);

// After the request or alarm that ran Pi's work:
this.ctx.waitUntil(tracing.flush());
```

`instrument` returns the options with tracing's telemetry, and with a view of your registry that adds tracing's extension, `tracing.extension` (named `agents.tracing`), after your extensions. It never changes your registry. If you pass your own `telemetry`, it still receives every span.

`tracing.observe(harness)` watches the harness's commits for runs that Pi's scheduler ends outside the run's own spans, such as a run whose abort handler a crash kept cutting off until `settings.restartLimit` ended it. It also watches for tool calls that the scheduler ends that way, which get an `execute_tool` span with error status. Without it, such a run's `invoke_agent` span and such a call's `execute_tool` span are never written, and the run tracing starts for an input that joins another run or is withdrawn stays in memory until a limit evicts it. Call it on every harness you open with tracing. `PiHarness` calls it for you.

One `piTracing()` can serve any number of harnesses, over one storage or several.

To wire tracing yourself, for example to choose a conversation's extensions by hand, use its two parts instead of `instrument`:

```ts
registry.install(tracing.extension); // last, after your extensions

const harness = await Harness.open(
  storage,
  { models, registry, telemetry: tracing.telemetry },
  context
);
tracing.observe(harness);
```

`tracing.telemetry` gives spans their structure, timings, usage and status. `tracing.extension` records their content. Install the extension last, so it records requests as they were sent, and include it in any list of extensions you select. Unlike `instrument`, this does not forward Pi's spans to a telemetry of your own.

Each run is one `invoke_agent` span, with a `chat` span for each model request and an `execute_tool` span for each tool call. A subagent's run nests under the tool call that started it. A run that a restart interrupts keeps its trace: Pi stores each task's trace context with the task, and the process that resumes the task continues the same spans. Token usage and cost are on the `chat` spans. A deferred response (`settings.stream.deferred`) has two: the request, and the poll that fetched the answer, which carries the answer's usage.

Spans get their timings, usage and status from Pi's telemetry, and their content from `tracing.extension`. It is added to `settings.extensions` when you set that list. A conversation that selects its own extensions (an `extensions` array in its agent state) must list `tracing.extension`, or its spans have no content.

| Option                                                           | What it sets                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exporter`                                                       | Required. Where spans go: the `otlp` binding, or anything with its `ingest()`, such as `memoryExporter()` in tests.                                                                                                                                                                                                                       |
| `agentId`, `conversationId`, `agentName`                         | `gen_ai.agent.id`, `gen_ai.conversation.id` (default: Pi's session ID for the conversation, refer to [Conversation IDs](#conversation-ids)) and `gen_ai.agent.name`. `agentName` is a string, which names the runs that are not subagents, or a function of the run. A subagent defaults to its tool's name, and any other run to `"pi"`. |
| `attributes`                                                     | More attributes on every span of a run, such as a tenant ID. Asked once a run in each process, when its first span opens, and for a subagent's run separately. Return IDs, not content.                                                                                                                                                   |
| `identifyTool`                                                   | What a tool call is, when the name of its tool does not say, such as a tool that runs one of several operations. Receives the name and arguments of the call, and returns a `name`, `type` (`gen_ai.tool.type`) and `attributes` for its span. Return names, not content: they are recorded whatever the content options are.             |
| `state`                                                          | Where the answer from `identifyTool` is kept until the span of the call is written, so a call that a restart interrupts keeps it. Pass `ctx.storage.kv` in a Durable Object. `PiHarness` does this for you. Nothing else is stored.                                                                                                       |
| `content`                                                        | All content on or off: messages, system instructions, full tool definitions, tool arguments and results, and error text. On by default. Tool names are always recorded.                                                                                                                                                                   |
| `messages`, `systemInstructions`, `tools`, `toolCalls`, `errors` | One kind of content each, overriding `content`: `{ errors: false }` records everything but error text. Each takes `true`, `false`, or a function asked as spans are written.                                                                                                                                                              |
| `onError`                                                        | Tracing's own warnings, such as a failed export. Default: a line on `console.warn`.                                                                                                                                                                                                                                                       |

Tracing never fails or slows Pi. A failed export is reported through `onError` and dropped, not retried.

### Conversation IDs

By default, `gen_ai.conversation.id` is Pi's session ID for the conversation: a UUID that Pi creates with each conversation, stores with it, and sends to the model provider as `sessionId`. Every run of a conversation reports the same ID, across restarts and in every process. A forked conversation gets a new one. A subagent's runs report their root run's ID, so one trace has one conversation ID. `pi.conversation.id` is Pi's own number for the conversation, which is only unique within one storage. Tracing reads the session ID before the run's first model request, so a run that makes no request in a process that has not read it, such as one that Pi's scheduler ends after a restart, reports no conversation ID.

To use your own ID instead, pass `conversationId`. It applies to every span of the run and to its subagents. Pass a string when one storage holds one session, such as a Durable Object per chat:

```ts
const tracing = piTracing({
  exporter: env.OTLP,
  agentId: this.ctx.id.toString(),
  conversationId: this.ctx.id.toString()
});
```

When one storage holds several sessions, pass a function. It receives the run, with Pi's conversation number, which you map to your session:

```ts
const tracing = piTracing({
  exporter: env.OTLP,
  conversationId: (run) => sessionIdFor(run.conversationId)
});
```

There is no conversation ID per submission. Put a user's ID in `attributes` rather than `conversationId`, because one user has many conversations. It is set on every span of the run, so you can group token usage and cost by user:

```ts
const tracing = piTracing({
  exporter: env.OTLP,
  attributes: () => ({ "user.id": userId })
});
```

To show users an ID they can quote when they report a problem, show your own `conversationId`, or read Pi's session ID for the conversation:

```ts
import { ProviderDoc } from "@earendil-works/pi-durable";

const sessionId = await conversation.commit(
  async (tx) => (await tx.doc(ProviderDoc, conversation.id)).sessionId,
  context
);
```
