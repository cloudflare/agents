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

`agents/observability/ai` instruments the Vercel AI SDK with Workers' native
custom spans. It projects the scalar subset supported by the Workers `Span` API
onto the current
[OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai).
Spans flow to Workers Observability and configured OTLP destinations. The
integration is a no-op when the runtime has no native tracing capability.

**Think agents are traced out of the box.** Enable
`observability: { traces: { enabled: true } }` in `cloudflare.config.ts`; no Think option is required.
A turn gets an `invoke_agent {agent class}` operation span, `chat {model}` model
spans, and `execute_tool {tool}` spans. Think always supplies its durable
identity: `gen_ai.agent.name` is the class name, `gen_ai.agent.id` is the named
instance, and `gen_ai.conversation.id` is the opaque Durable Object ID. These
are defaults; `beforeTurn` can override `functionId` or the corresponding
metadata fields for applications with a different identity model. Payload
storage is off by default. Set `storeMessages` and/or `storeTools` on the Think
agent to opt in; these are wrapper settings, not span attributes.

The Agents pages in the Cloudflare dashboard and the agent-traces API list a
Worker's agent traces only when the Worker opts in. The opt-in is a setting of
Workers Observability, not of this package: `observability.agents.enabled`.
`cloudflare.config.ts` does not accept this key yet: `cf` rejects it with
`worker.observability: Unrecognized key: "agents"`. A Worker that needs the
opt-in sets it in its Wrangler configuration, beside `traces`:

```jsonc
{
  "observability": {
    "traces": { "enabled": true },
    "agents": { "enabled": true }
  }
}
```

Wrangler may warn about the key (`Unexpected fields found in observability
field: "agents"`) and still deploys it.

### What an `AIChatAgent` trace shows

Each call of `onChatMessage` is an `invoke_agent` span named for your class.
It opens before the call and ends when the reply's stream ends. It carries
`gen_ai.agent.name`, `gen_ai.agent.id` and `gen_ai.conversation.id` (the
instance name) and the turn's `cloudflare.agents.turn.*` attributes. A stop
ends it at the stop, marked `cloudflare.agents.canceled`. A turn recovered
after a reset has one span for each attempt.

In an agent that is not a sub-agent, the spans of a turn that is stopped, or
that another message arrives during, reach an exporter with their names
only, as on the previous release.

When `onChatMessage` calls a wrapped `streamText` or `generateText`
(`wrapAISDK`), that call's `chat` and `execute_tool` spans are children of
this span, and its model, usage and finish reason are written on it. The
wrapped call opens no `invoke_agent` span of its own.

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

Beside the `invoke_agent`, `chat` and `execute_tool` spans, Think groups its
own work under spans that are not GenAI operations. Each carries
`cloudflare.agents.component` set to `think`.

- **A turn.** A `prepare_agent` span, with the turn's
  `cloudflare.agents.turn.*` attributes, covers building the turn before its
  `invoke_agent` span opens. When the turn called tools, the `invoke_agent`
  span carries `cloudflare.agents.tool.count`. It also carries the token
  details the model reported, summed over the turn's model calls
  (`gen_ai.usage.cache_creation.input_tokens`,
  `gen_ai.usage.cache_read.input_tokens` and
  `gen_ai.usage.reasoning.output_tokens`). When a turn is stopped, its span ends
  at the stop. In an agent that is not a sub-agent, the stopped turn's
  spans reach an exporter with their names only, as on the previous release.
- **A chat request.** As for `AIChatAgent`, a request from a client is
  accepted inside `chat_interaction`. Think stores the request's messages as
  its turn starts, inside `persist_incoming_messages`, and each attempt of
  the turn then runs inside `chat_turn`, with the `invoke_agent` span and
  `persist_chat_result` (the store of the reply) under it. These carry the
  turn's `cloudflare.agents.turn.*` attributes.
- **A submission.** `submitMessages()` accepts inside `chat_submission`, with
  `accept_chat_submission` under it. The submission's run is a `chat_submission`
  span with `execute_chat_submission` under it.
- **A start.** `think_start` covers Think's start. Under it, in order:
  `initialize_think_session`, `hydrate_think_session`, `initialize_think_chat`,
  the Agent's own `agent_start` (which has no `think` component attribute),
  `recover_think_durable_work` and `reconcile_think_schedules`.

### Limits of a chat trace

- **The tree of a turn.** On `AIChatAgent`, a request from a client gives
  `chat_interaction`, with `chat_turn` under it and the turn's other spans
  under `chat_turn`. On Think, `prepare_agent` and `chat_turn` are both
  directly under `chat_interaction`, and so is `persist_incoming_messages`
  when the turn stores messages the request brought: `prepare_agent` is beside
  `chat_turn`, not under it.
- **A turn cut at a root.** In an agent that is not a sub-agent, a later
  message from a client (such as a stop, or a request from a second tab) cuts the
  running turn's spans: they reach an exporter with their names only, and the
  turn has no `persist_chat_result` span. A stopped `AIChatAgent` turn at a
  root is not listed in the Agents pages of the dashboard. In a sub-agent the
  same turns are exported whole, with the turn's attributes, and a stopped
  turn is marked `cloudflare.agents.canceled`.
- **`chat_turn` at a root.** On an `AIChatAgent` that is not a sub-agent, the
  `chat_turn` of a turn that starts as a client's request is accepted ends
  at that acceptance, and is marked `cloudflare.agents.span.truncated` =
  `true`. Its
  `invoke_agent` child runs on and keeps its attributes. The `chat_turn` of a
  continuation is not truncated.

### AI SDK v6 and v7

Wrap the SDK namespace and call the wrapped functions:

```ts
import * as ai from "ai";
import { wrapAISDK } from "agents/observability/ai";

const { generateText, streamText } = wrapAISDK(ai);
```

`wrapAISDK` supports AI SDK v6 and v7. It instruments `generateText`,
`streamText`, `generateObject`, and `streamObject`. You do not need to register a
telemetry integration for Agents tracing on AI SDK v7.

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

Pass `storeMessages: true` to write full input/output message arrays to `chat`.
The JSON follows the OpenTelemetry GenAI schemas: messages use `{ role, parts }`,
text and reasoning parts use `{ type, content }`, tool parts use `tool_call` /
`tool_call_response`, and every output message includes `finish_reason`. Pass
`storeTools: true` to write tool arguments and results to `execute_tool`:

```ts
const traced = wrapAISDK(ai, {
  storeMessages: true,
  storeTools: true
});
```

When a gateway-backed provider exposes its AI Gateway log ID through response
headers, provider metadata, or the Workers AI binding, the corresponding
`chat` span includes `cloudflare.ai_gateway.log.id`. The attribute is omitted
when no actual response exposes an ID; the wrapper does not infer one or make an
extra request.

### Identity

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

For direct v6 wrapper calls, supply identity explicitly:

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

AI SDK v7 has no telemetry metadata bag. Put additional identity in
`runtimeContext` and explicitly include those fields:

```ts
await generateText({
  model,
  prompt: "...",
  runtimeContext: {
    conversationId: "conversation-123"
  },
  telemetry: {
    functionId: "booking-agent",
    includeRuntimeContext: {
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
| `gen_ai.input.messages`, `gen_ai.output.messages`                                  | Opt-in OTel-schema model messages on `chat`, including tool parts and output finish reasons  |
| `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`                            | Opt-in tool arguments/results on `execute_tool`                                              |
| `user.id`                                                                          | Explicit v6 metadata key `user.id`                                                           |
| `error.type`                                                                       | Low-cardinality error class; raw error messages are never recorded                           |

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

`gen_ai.response.finish_reasons` and `gen_ai.request.stop_sequences` are arrays
in OTel. Workers' custom `Span.setAttribute` currently accepts only a string,
number, or boolean, so the wrapper omits those attributes rather than placing
JSON text under an array-typed key. Failures emit `error.type` and, on runtimes
with `Span.setStatus()` (the 2026-10-26 release or later), set span status
`error` without a description. Status is span state, exported to OpenTelemetry
destinations, not an attribute; the raw error message is never recorded.
Cancellations leave the status unset.

### Context and safety

Payload storage is explicit and off by default. `storeMessages` writes only
`gen_ai.input.messages` / `gen_ai.output.messages` on `chat`; when the message
attribute exceeds its budget, the wrapper repeatedly drops the oldest
unprotected message (index 2), preserving the first two messages and newest
tail. `storeTools` writes only `gen_ai.tool.call.arguments` /
`gen_ai.tool.call.result` on `execute_tool`. The flags themselves are never
written to telemetry metadata or spans.

System instructions that the AI SDK presents to the model as a system-role chat
message remain in `gen_ai.input.messages`, which OTel explicitly permits for
instructions that are part of chat history. The wrapper does not separately
copy the raw `system` parameter into `gen_ai.system_instructions`. Schemas,
request headers, provider options, and raw error messages are never recorded.
The optional AI Gateway reference is a bounded opaque log ID; response headers
and provider metadata themselves are not recorded. Metadata and context values
must be scalar; objects and arrays are dropped.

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

`agents/observability/pi` traces a [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) `Harness` as [OpenTelemetry GenAI spans](https://opentelemetry.io/docs/specs/semconv/gen-ai/), built from Pi's own telemetry, and sends them to an OTLP sink such as the `otlp` binding. It is experimental. With `PiHarness`, set its `tracing` option instead (refer to [Trace runs](./harnesses/pi.md#trace-runs)): the harness fills in the identity and flushes for you.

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
| `content`                                                        | All content on or off: messages, system instructions, full tool definitions, tool arguments and results, and error text. Off by default. Tool names are always recorded.                                                                                                                                                                  |
| `messages`, `systemInstructions`, `tools`, `toolCalls`, `errors` | One kind of content each, overriding `content`: `{ content: true, errors: false }` records everything but error text. Each takes `true`, `false`, or a function asked as spans are written.                                                                                                                                               |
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
