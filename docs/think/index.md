# Think (Experimental)

`@cloudflare/think` is an opinionated chat agent base class for Cloudflare Workers. It handles the full chat lifecycle — agentic loop, message persistence, streaming, tool execution, client tools, stream resumption, and extensions — all backed by Durable Object SQLite.

Think works as both a **top-level agent** (WebSocket chat to browser clients via `useAgentChat`) and a **sub-agent** (RPC streaming from a parent agent via `chat()`).

> **Experimental.** The API surface is stable but may evolve before graduating out of experimental.

## Related package documentation

Think builds on packages that are installed alongside it:

- `agents/docs/index.md` — Durable Objects, state, routing, sessions, scheduling, MCP, and shared agent primitives
- `@cloudflare/codemode/docs/index.md` — sandboxed execution, tool providers, connectors, approvals, and snippets
- [`@cloudflare/computer`](https://github.com/cloudflare/computer/tree/main/packages/computer) — the Workspace, its execution backends, and the workspace tools

## Why Think

Think is for agents whose work must outlive the request. The opinionated pieces are the ones that are tedious and dangerous to get right by hand:

- **Durable turns** — an in-flight turn survives Durable Object eviction and resumes; it is not silently lost on deploy or hibernation.
- **Recovery-aware delivery** — replies are snapshotted as `accepted`, `streaming`, or `completed`, so a restart replays a not-yet-streamed answer but posts a safe interruption notice instead of a duplicate partial. See [Delivery and Recovery](./messengers.md#delivery-and-recovery).
- **Durable submissions** — webhooks and RPC callers submit a turn with an idempotency key and check status later. See [Programmatic Submissions](./programmatic-submissions.md).
- **Sessions, not just a message list** — tree-structured history with branching, compaction, and full-text search.
- **Human-in-the-loop and client tools** — a turn can pause for approval or a browser-side tool and resume later, without holding a request open. See [Human in the Loop](https://github.com/cloudflare/agents/blob/main/docs/agents/human-in-the-loop.md) and [Client Tools](./client-tools.md).

If you only need a chat-protocol adapter where you own the loop and the `Response`, use [`AIChatAgent`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md) instead. See [Choose your path](https://github.com/cloudflare/agents/blob/main/docs/agents/index.md#choose-your-path) for the full comparison.

## Quick Start

### Install

```sh
npm install @cloudflare/think @cloudflare/computer agents ai zod
```

`workers-ai-provider` is bundled with Think, so the common case needs no extra provider package — `getModel()` can return a model id string.

### Server

```typescript
import { Think } from "@cloudflare/think";
import { routeAgentRequest } from "agents";

export class MyAgent extends Think<Env> {
  getModel() {
    // Resolved via Think's built-in workers-ai-provider off the `AI` binding.
    // Use a "@cf/..." id for Workers AI, or a "provider/model" slug like
    // "openai/gpt-5.5" to route through AI Gateway.
    return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
```

That is it. Think handles the WebSocket chat protocol, message persistence, the agentic loop, message sanitization, stream resumption, client tool support, and workspace file tools. The built-in `read` tool reads text with line numbers and passes images/PDFs through to multimodal-capable models.

## Messengers

Think agents can receive and reply to messenger webhooks directly. Messenger
helpers are exported from `@cloudflare/think/messengers`, while provider
implementations use provider subpaths so unused Chat SDK adapters are not
bundled.

For Telegram messengers, also install the Telegram adapter:

```bash
npm install @chat-adapter/telegram
```

```typescript
import { Think } from "@cloudflare/think";
import { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
import telegramMessenger from "@cloudflare/think/messengers/telegram";

export { ThinkMessengerStateAgent };

export class SupportAgent extends Think<Env> {
  getMessengers() {
    return {
      telegram: telegramMessenger({
        token: this.env.TELEGRAM_BOT_TOKEN,
        userName: "support_bot",
        secretToken: this.env.TELEGRAM_WEBHOOK_SECRET_TOKEN
      })
    };
  }
}
```

The root Think agent handles messenger webhook routes before user-defined
`onRequest` fallback. By default, the `telegram` key maps to
`/messengers/telegram/webhook`. Direct messages and mentions route to the model
by default. New mentions subscribe the thread so later mentions are still
observed; ordinary subscribed-thread messages and button actions are opt-in with
`respondTo: ["subscribed-thread", "action"]`. Each Chat SDK thread gets its own
Think sub-agent for memory isolation. A root agent owns one Chat SDK runtime for
all configured messengers, so multiple providers share state and webhook
handling without competing over Chat SDK singleton registration.

Use `conversation: "self"` to run messenger turns on the root Think agent:

```typescript
telegramMessenger({
  token: this.env.TELEGRAM_BOT_TOKEN,
  userName: "support_bot",
  secretToken: this.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
  conversation: "self"
});
```

Messenger state is backed by `agents/chat-sdk`. Export
`ThinkMessengerStateAgent` from the Worker module so sub-agent routing can
resolve it. Production applications do not need a separate Durable Object
binding or migration for the state agent when it is mounted as a sub-agent
facet.

Inbound messenger replies use `chat()` with a streaming callback inside an
idempotent root-agent fiber. Use `submitMessages()` for non-streaming
programmatic sends, scheduled digests, or background work. Normalized messenger
events include thread, author, message, capabilities, actions, and attachment
metadata. Attachment bytes are fetched only when the provider supplies a safe
fetch function.

Messenger reply recovery stores serializable event and thread snapshots. If a
Durable Object restarts before streaming starts, Think can resume the answer; if
it restarts after streaming has begun, the delivery policy posts the configured
interruption message. `getMessengerContext()` returns the initiating messenger
context during the turn. Telegram webhook verification must be explicit: set
`secretToken`, provide `verifyWebhook`, or use `verifyWebhook: false` to opt out
intentionally. Custom `chatSdkMessenger()` definitions must also choose a
verification posture explicitly. Delivery failures use a generic user-facing
error by default so internal exception details are not posted into external
chats.

### Client

```tsx
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/think/react";

function Chat() {
  const agent = useAgent({ agent: "MyAgent" });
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
        <input name="input" placeholder="Send a message..." />
        <button type="submit">Send</button>
      </form>
    </div>
  );
}
```

### Wrangler configuration

Export each top-level Think class from the Worker entry and configure its
Durable Object binding and migration explicitly.

```jsonc
{
  "compatibility_date": "2026-06-11",
  "compatibility_flags": ["nodejs_compat"],
  "ai": { "binding": "AI" },
  "durable_objects": {
    "bindings": [{ "class_name": "MyAgent", "name": "MyAgent" }]
  },
  "migrations": [{ "new_sqlite_classes": ["MyAgent"], "tag": "v1" }],
  "main": "src/server.ts"
}
```

## Think vs AIChatAgent

Both Think and [`AIChatAgent`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md) extend `Agent` and speak the same `cf_agent_chat_*` WebSocket protocol. They serve different goals.

**AIChatAgent** is a protocol adapter. You override `onChatMessage` and are responsible for calling `streamText`, wiring tools, converting messages, and returning a `Response`. AIChatAgent handles the plumbing — message persistence, streaming, abort, resume — but the LLM call is entirely your concern.

**Think** is an opinionated framework. It makes decisions for you: `getModel()` returns the model, `getSystemPrompt()` or `configureContext()` sets the prompt, `getTools()` returns tools. Think runs the complete agentic loop itself; there is no `onChatMessage` to override. You customize individual pieces through these overrides and the lifecycle hooks (`beforeTurn`, `beforeStep`, `beforeToolCall`, and so on), not the whole pipeline.

| Concern                | AIChatAgent                                                      | Think                                                      |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| **Minimal subclass**   | ~15 lines (wire `streamText` + tools + system prompt + response) | 3 lines (`getModel()` only)                                |
| **Storage**            | Sessions, used as a single linear transcript                     | Sessions: tree-structured messages, compaction, FTS5       |
| **Regeneration**       | Destructive (old response deleted)                               | Non-destructive branching (old responses preserved)        |
| **Context management** | Manual                                                           | Context blocks with LLM-writable persistent memory         |
| **Sub-agent RPC**      | Not built in                                                     | `chat()` with `StreamCallback`                             |
| **Programmatic turns** | `saveMessages()`                                                 | `saveMessages()`, `submitMessages()`, `continueLastTurn()` |
| **Compaction**         | `maxPersistedMessages` (deletes oldest)                          | Non-destructive summaries via overlays                     |
| **Search**             | Not available                                                    | FTS5 full-text search within the conversation              |

### When to use AIChatAgent

- You need full control over the LLM call (RAG, multi-model, custom streaming)
- You are migrating from AI SDK v4 (`autoTransformMessages` provides the bridge)
- You want the `Response` return type for HTTP middleware or testing
- You are building a simple chatbot with no memory requirements

### When to use Think

- You want to ship fast (3-line subclass with everything wired)
- You need persistent memory (context blocks the model can read and write)
- You need long conversations (non-destructive compaction)
- You need conversation search (FTS5)
- You are building a sub-agent system (parent-child RPC with streaming)
- You need proactive agents (programmatic turns from scheduled tasks or webhooks)
- You need durable async submission for webhook/RPC callers — see [Programmatic submissions](./programmatic-submissions.md)

## Choosing a Turn API

Think has several ways to start or continue a turn. They all funnel through one
public entry point — `runTurn(options)` — and the older methods remain as
convenience shortcuts.

### `runTurn()`

> **Experimental.** Stable in shape, but may evolve before Think graduates.

`runTurn()` is the unified turn-admission API. One method, three modes, selected
by `options.mode`:

| Mode               | Use when                                                     | Returns                         | Shortcut for       |
| ------------------ | ------------------------------------------------------------ | ------------------------------- | ------------------ |
| `"wait"` (default) | The caller can block until the model response is finished    | `Promise<TurnResult>`           | `saveMessages()`   |
| `"submit"`         | The caller needs fast, durable acceptance and a later status | `Promise<SubmitMessagesResult>` | `submitMessages()` |
| `"stream"`         | The caller wants the response streamed to a callback (RPC)   | `Promise<void>`                 | `chat()`           |

The `input` accepts a string, a `UIMessage`, an array of messages, or — in
`wait` and `stream` modes — a function `(current) => UIMessage[]` evaluated at
admission. (`submit` does not accept function input.)

```typescript
// wait — block for the result
const result = await this.runTurn({ input: "Summarize the latest thread" });
if (result.status === "completed") {
  // result.message is the assistant SessionMessage; result.continuation is false.
  // When beforeTurn returns a structured `output` spec, result.output holds
  // the parsed value; an answer that does not parse ends the turn with "error".
}

// submit — durable acceptance, check status later
const submission = await this.runTurn({
  mode: "submit",
  input: "Process this webhook",
  idempotencyKey: inboundEventId // dedupe; safe to retry
});
// submission.accepted is true on first accept; submission.status is "pending"

// stream — drive a callback (the same surface as chat())
await this.runTurn({
  mode: "stream",
  input: "Stream me",
  callback: {
    onStart({ requestId }) {},
    onEvent(json) {}, // UIMessageChunk JSON
    onDone() {},
    onError(error) {}
  }
});
```

Continue the last assistant turn (instead of sending new input) by passing
`continuation: true` in `wait` mode — pass exactly one of `input` or
`continuation`:

```typescript
await this.runTurn({ continuation: true });
```

Key behaviors:

- **Blocking modes cannot nest.** Calling `wait`/`stream`/`continuation` (or the
  equivalent shortcut) from _inside_ an active turn — for example, from a tool's
  `execute` — throws, because it would deadlock the turn queue. From inside a
  turn, use `runTurn({ mode: "submit" })` (durable, runs after the current turn
  frees the queue) or [`addMessages()`](#adding-messages-without-a-turn)
  (transcript only, no inference).
- **`submit` is idempotent.** Pass `submissionId` and/or `idempotencyKey`;
  re-submitting a known key returns the existing record with `accepted: false`
  instead of starting a second turn. See [Programmatic
  Submissions](./programmatic-submissions.md).
- **Recovery-safe.** The `wait`, `stream`, and drained `submit` paths all run
  inference inside a recovery fiber, so an interrupted turn resumes after
  eviction.

`runTurn` is exported alongside its option and result types: `RunTurnOptions`,
`RunTurnWait`, `RunTurnSubmit`, `RunTurnStream`, `TurnInputMessages`, and
`TurnResult`.

### Picking a shortcut

The table below maps each scenario to the most direct call. Each shortcut has an
unchanged signature; reach for them when you want the narrower surface, or use
`runTurn()` when you want one mental model.

| Use case                                                       | API                                             |
| -------------------------------------------------------------- | ----------------------------------------------- |
| A browser user sends chat messages                             | `useAgentChat` over the WebSocket chat protocol |
| Server code can wait for the model response                    | `saveMessages()`                                |
| Server code needs fast durable acceptance and later status     | `submitMessages()`                              |
| Code should create recurring prompt-driven turns or handlers   | `getScheduledTasks()`                           |
| Parent code needs direct streaming RPC to a specific child     | `subAgent(...).chat()`                          |
| A parent agent delegates work to a retained child agent        | `agentTool()` or `runAgentTool()`               |
| Surround a turn with idempotent app-owned side effects         | `startFiber()`                                  |
| Coordinate multi-step durable orchestration                    | Workflows                                       |
| Add context or messages without starting a model turn          | `addMessages()`                                 |
| Advanced subclass or recovery code continues an assistant turn | `continueLastTurn()`                            |

Use [`saveMessages()`](./sub-agents.md#programmatic-turns-with-savemessages)
when the caller owns the trigger and can wait for the turn to finish. Use
[`submitMessages()`](./programmatic-submissions.md) when timeout ambiguity would
make retries unsafe.

Use [`chat()`](./sub-agents.md#sub-agent-via-chat) for low-level parent-to-child
streaming when your code owns forwarding, cancellation, and replay policy. Use
[Agent Tools](https://github.com/cloudflare/agents/blob/main/docs/agents/agent-tools.md) when a parent model or workflow delegates to a
child agent and you want retained child runs, event replay, abort bridging, and
UI drill-in.

Use [`startFiber()`](https://github.com/cloudflare/agents/blob/main/docs/agents/durable-execution.md#startfiber) outside Think when the
durable unit is an application job around a turn: accepting a webhook once,
restoring a serialized channel/thread target, posting a visible reply, or
recording app-level recovery policy. Think submissions own conversation
admission and turn serialization; managed fibers own external job acceptance,
idempotent side effects, and application recovery. Think and AIChat internals
continue to use raw `runFiber()` for stream recovery because those fibers are
internal recovery records, not externally inspectable application jobs.

Use [Workflows](https://github.com/cloudflare/agents/blob/main/docs/agents/workflows.md) when the durable unit is a multi-step process
with retries per step, long waits, external events, or approvals.

### Adding messages without a turn

Use `addMessages()` to write to the transcript **without** starting a model turn
— for importing prior history or injecting background context the next turn
should see:

```typescript
await this.addMessages([
  {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: "Imported context" }]
  }
]);
```

`addMessages()` appends (or upserts) into the Session tree:

- It does **not** run inference and does **not** enter the turn queue, so it is
  safe to call from inside a tool's `execute` without deadlocking.
- Array entries are appended **linearly** (each attaches under the previous one),
  so imported history stays a single path. By default the first message attaches
  to the latest committed leaf; pass `parentId` to attach elsewhere, or `null`
  for a root message.
- Appends are **idempotent by message id**. Pass `{ mode: "upsert" }` to update
  an existing message in place instead.

This is distinct from `saveMessages()` (which runs a turn) and from
`AIChatAgent`'s `persistMessages()` (which replaces/reconciles a flat array
rather than appending into a tree). The supported pattern is "add context, then
run a turn": call `addMessages()`, then `saveMessages()` / the WebSocket chat
path.

## Configuration Overrides

| Method / Property          | Default                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getModel()`               | throws                           | Return a model id `string` (resolved via the bundled `workers-ai-provider` off `getAIBinding()` — a `@cf/...` id hits Workers AI, a `"provider/model"` slug routes through AI Gateway) or a `LanguageModel`                                                                                                                                                                                                                                                                                                                 |
| `getGateway(model)`        | `undefined`                      | AI Gateway options (`id`, `metadata`, cache settings) for a string model — see [AI Gateway options](#ai-gateway-options)                                                                                                                                                                                                                                                                                                                                                                                                    |
| `getAIBinding()`           | `this.env.AI`                    | Workers AI binding used to resolve string models from `getModel()`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `getSystemPrompt()`        | `"You are a helpful assistant."` | Instructions at the top of the system prompt, above context blocks. The default is used only with no context blocks                                                                                                                                                                                                                                                                                                                                                                                                         |
| `getTools()`               | `{}`                             | AI SDK `ToolSet` for the agentic loop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `getScheduledTasks()`      | `{}`                             | Code-declared recurring prompts or handlers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `getDefaultTimezone()`     | `undefined`                      | Default timezone for wall-clock scheduled tasks                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `getMessengers()`          | `{}`                             | Messenger ingress and delivery declarations — see [Messengers](./messengers.md)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `getActions()`             | `{}`                             | Server actions (idempotency, approvals, authorization) compiled into tools — see [Actions](./actions.md)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `configureChannels()`      | `{}`                             | Per-channel policy and surfaces beyond the implicit `web` channel — see [Channels](./channels.md)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `messengerConcurrency`     | Burst, 600 ms                    | Chat SDK concurrency strategy for every messenger on the agent. Set it as a class field — see [Messengers](./messengers.md#change-the-concurrency-strategy)                                                                                                                                                                                                                                                                                                                                                                 |
| `truncationStep`           | `8`                              | Move the read-time truncation cutoff once every this many messages. `1` cuts every turn — see [Prompt caching](#prompt-caching)                                                                                                                                                                                                                                                                                                                                                                                             |
| `maxSteps`                 | `10`                             | Max tool-call rounds per turn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sendReasoning`            | `true`                           | Send reasoning chunks to chat clients                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `configureSession()`       | identity                         | Configure the default session handle: compaction and search — see [Sessions](https://github.com/cloudflare/agents/blob/main/docs/agents/sessions.md)                                                                                                                                                                                                                                                                                                                                                                        |
| `configureContext()`       | `[]`                             | Declare prompt context blocks — see [Session and context](#session-and-context)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `hydrationByteBudget`      | 32 MiB                           | Byte budget for startup transcript hydration. Charges each row its stored bytes plus the attachment bytes it re-inflates                                                                                                                                                                                                                                                                                                                                                                                                    |
| `mediaEviction`            | `true`                           | Media eviction policy: aged media leaves the conversation and is preserved as a Workspace file. `false` keeps aged media in the conversation                                                                                                                                                                                                                                                                                                                                                                                |
| `getSkills()`              | `[]`                             | Return Agent Skills sources for on-demand skill activation                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `getSkillScriptRunner()`   | `null`                           | Enable the optional `run_skill_script` tool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fetchTools`               | `false`                          | Opt-in allowlisted, read-only HTTP fetch tools (`fetch_url` + per-binding `fetch_<name>`). Set to a config object; see [Fetch tool](#fetch-tool)                                                                                                                                                                                                                                                                                                                                                                            |
| `messageConcurrency`       | `"queue"`                        | How overlapping submits behave — see [Client Tools](./client-tools.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `includeMcpTools`          | `true`                           | Automatically convert connected MCP tools to AI SDK tools and merge them into model turns                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `waitForMcpConnections`    | `false`                          | Wait for MCP servers before inference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `chatRecovery`             | Always on                        | Durable recovery configuration. See [`ChatRecoveryConfig`](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#stream-recovery) for all options and defaults.                                                                                                                                                                                                                                                                                                                                         |
| `chatStreamStallTimeoutMs` | `0` (off)                        | Opt-in inactivity watchdog: abort a turn whose model stream produces no chunk for this long (measures the gap between chunks, including tool execution — set above your slowest model TTFT + tool, e.g. `120_000`). Emits a `chat:stream:stalled` event; the stall routes into bounded recovery (see below) instead of an infinite spinner, and only terminalizes once the budget is exhausted. Override per-turn via `TurnConfig.chatStreamStallTimeoutMs` (returned from `beforeTurn`) for a turn with a known-slow tool. |
| `contextOverflow`          | `undefined`                      | Opt-in mid-turn context-overflow handling: `{ reactive?, maxRetries?, proactive? }`. Requires a session compaction function. See [Context-window overflow recovery](#context-window-overflow-recovery).                                                                                                                                                                                                                                                                                                                     |

### AI Gateway options

When `getModel()` returns a string, override `getGateway(model)` to choose the
AI Gateway and attach metadata to the request log. Think calls it each time it
resolves a string model: once per turn, plus once for each string `model`
override returned from `beforeTurn` or `beforeStep`. It can read
`this.activeTurn`, `this.getMessengerContext()`, or agent state:

```ts
import { Think } from "@cloudflare/think";

export class SupportAgent extends Think<Env> {
  getModel() {
    return "openai/gpt-5.5";
  }

  getGateway() {
    return {
      id: "support",
      metadata: { agent: this.name, trigger: this.activeTurn?.trigger ?? null }
    };
  }
}
```

A `"provider/model"` slug uses the account's `default` gateway when
`getGateway()` returns `undefined`. A `@cf/...` id calls Workers AI directly
unless you return a gateway. `getGateway()` is not called when `getModel()`
returns a `LanguageModel`, or when an overridden `resolveModel()` builds the
model without calling `super.resolveModel()`.

### MCP tools exposed outside the harness

Think normally calls `this.mcp.getAITools()` while assembling every turn. If you expose MCP tools through Code Mode or another mechanism outside Think's automatic tool set, set `includeMcpTools = false` to avoid direct JSON Schema-to-Zod materialization:

```typescript
export class MyAgent extends Think<Env> {
  includeMcpTools = false;
  waitForMcpConnections = true;
}
```

This setting affects only Think's automatic AI SDK tool merge. Connections still register, restore, discover, and wait normally; raw tool listing and calls, Code Mode access, and explicit `this.mcp.getAITools()` calls are unchanged. Returning `activeTools: []` from `beforeTurn` does not provide the same behavior because tool conversion occurs before that hook.

See [Tools](./tools.md#mcp-tools) for MCP setup and alternative exposure paths.

## Agent Skills

Think supports [Agent Skills](https://agentskills.io/): on-demand
instructions, references, and scripts. A skill is a directory with a
`SKILL.md` file. Think adds each skill's name and description to the system
prompt and gives the model tools to load a skill when a task matches it.

The simplest place to keep skills is the agent's Workspace. Every
`/workspace/.agents/skills/<name>/SKILL.md` is a skill, and the files beside it
are its resources:

```typescript
import { Think, skills } from "@cloudflare/think";

export class MyAgent extends Think<Env> {
  getSkills() {
    return [skills.workspace(this.workspace)];
  }
}
```

```text
/workspace/.agents/skills/release-notes/SKILL.md
/workspace/.agents/skills/release-notes/scripts/format-release-notes.js
/workspace/.agents/skills/release-notes/references/style-guide.md
```

Think lists every source before each turn, so a skill written, edited, or
deleted in the Workspace (by you, a user, or the agent itself) takes effect on
the next turn. Pass `{ root }` to read from another directory. Skill scripts
are Workspace files too: give the Workspace a backend and the model runs them
with the `exec` tool.

Other sources:

| Source                                  | Reads skills from                                      |
| --------------------------------------- | ------------------------------------------------------ |
| `skills.workspace(workspace, { root })` | A `@cloudflare/computer` Workspace                     |
| `skills.r2(bucket, { prefix })`         | An R2 bucket with the same layout under `prefix`       |
| `skills.manifest({ id, skills })`       | Skills defined in code, for tests and small fixed sets |

Sources are applied in order. The first source to provide a skill name wins,
and later duplicates are skipped with a logged warning. `skills.r2()` reuses
a bucket listing for 60 seconds by default; set `refreshIntervalMs` to change
that.

Every `SKILL.md` is checked against the
[spec](https://agentskills.io/specification) and loaded the way the spec's
[guide for agents](https://agentskills.io/client-implementation/adding-skills-support)
recommends. A skill that breaks a rule, such as a `name` that is not 1-64
lowercase letters, digits, and hyphens, does not match its directory, or a
`description` over 1024 characters, still loads, and Think logs a warning for
each broken rule. A skill with no `description`, a `name` that is not a safe
single path segment, or frontmatter that is not YAML is skipped and logged.
Frontmatter whose values contain an unquoted `: ` is read again with those
values quoted. To check a skill before you write it, parse it with
`skills.parseSkill(markdown, { directory })` and require `warnings` to be
empty. Frontmatter keys the spec does not define are kept in
`skill.extraFields`. A skill with `disable-model-invocation: true` is not
shown to the model.

The parser, sources, and catalog live in `agents/skills` and work without
Think: `skills.parseSkill()` parses a `SKILL.md`, `skills.loadSkillCatalog()`
merges sources, and `createSkillTools()` from `agents/skills/tools/ai-sdk`
builds the AI SDK tools.
`@cloudflare/think` re-exports the module as `skills` and wires `getSkills()`
into every turn.

When skills are available, Think exposes:

| Tool                  | Purpose                                                             |
| --------------------- | ------------------------------------------------------------------- |
| `activate_skill`      | Load a matching skill's instructions and bundled resource list      |
| `read_skill_resource` | Read a bundled resource by `{ name, path }` or `skill-name/path`    |
| `run_skill_script`    | Run a bundled script when `getSkillScriptRunner()` returns a runner |

Skills are not always-on system prompt text. Use a context block from
`configureContext()` for behavior that should apply to every turn. Use skills
for task-specific procedures, references, scripts, templates, and assets that
should be loaded only when relevant.

Skills register a context block of their own. An overridden `getSystemPrompt()`
stays at the top of the system prompt, above every context block, so adding
skills never removes it.

The skills block is a `whenChanged: "remind"` block. When a skill is added,
edited, or removed mid-conversation, the frozen system prompt stays the same,
so the model provider's prompt cache stays warm. The new catalog goes to the
model as a reminder after the cached prefix on the next turn, and Think folds
it into the system prompt at the next rebuild: compaction, or clearing the
history.

### Skill script runner

For skills that live outside a Workspace, such as in R2, `skills.runner()` runs
bundled scripts through `run_skill_script`. It is experimental; prefer keeping
skills in a Workspace and running scripts with `exec`. It needs a Worker Loader
binding:

```jsonc
{
  "worker_loaders": [{ "binding": "LOADER" }]
}
```

```typescript
getSkillScriptRunner() {
  return skills.runner({ loader: this.env.LOADER });
}
```

Outside Think, import it from `agents/skills/runner`. It is a separate entry
point because it loads `just-bash` and `@cloudflare/codemode`.

The runner runs JavaScript, Python, and Bash scripts under `scripts/`. Python
runs as Python Dynamic Workers and Bash runs through `just-bash`. There is no
in-Worker bundler: a JavaScript script must be one self-contained module, so
compile TypeScript or multi-file scripts (for example with esbuild) before
storing the skill.

JavaScript scripts are function-style:

```javascript
export default async function run(input, ctx) {
  const guide = ctx.files["references/style-guide.md"]; // bundled text resources
  const docs = await ctx.workspace.readFile("README.md"); // gated by permission
  const summary = await ctx.tools.call("summarize", { input }); // explicit tools
  await ctx.output.writeFile("notes.md", summary); // scratch artifact
  return { ok: true };
}
```

`ctx` is `{ skill, files, workspace, tools, output }` (typed as
`SkillRunContext`). `ctx.files` holds bundled text resources by relative path,
`ctx.workspace` is gated by the workspace permission, `ctx.tools` only exposes
tools the runner was given, and `ctx.output.writeFile(name, content)` returns
scratch artifacts to the model (it does not mutate the workspace). Python and
Bash use the path-based contract instead: `/input.json`, `/context.json`,
bundled resources under `/skill`, and `/output` for artifacts.

Passing `workspaceInstance` gives scripts read-only workspace access by default.
Network access, tools, and workspace writes are opt-in. The default timeout is
30 seconds.

### Chat Recovery

Think always wraps chat turns in recoverable fibers. If the Durable Object is evicted mid-stream, Think reconstructs any buffered chunks, persists partial output, and schedules either a continuation of the assistant turn or a retry of the unanswered user turn. A continuation streams into the interrupted assistant message, so the recovered answer stays one message. An interrupted regeneration recovers on its own branch, beside the response it replaces. `chatRecovery = false` is no longer supported; assign an object only to tune recovery.

A continuation is a new model call, and with no output limit set a reasoning model can spend the provider's default budget on reasoning and add no text, so where that matters, return a `maxOutputTokens` from [`beforeTurn`](./lifecycle-hooks.md#turnconfig).

A stream-stall watchdog abort (`chatStreamStallTimeoutMs`, above) is treated as just another interruption and routes into this same bounded path. Think calls `onChatRecovery` (see below), preserves the settled partial, and schedules a continuation, so a transient hang recovers automatically. If the stall happens before the model produces its first chunk, there is no partial to continue, so Think retries the unanswered user message instead. A persistently hanging provider exhausts the budget and terminalizes through the **same** exhaustion handling as a deploy/eviction interruption: `onExhausted` fires, the `chat:recovery:exhausted` event is emitted, and the configured `terminalMessage` is shown (not a raw stall error).

For a stall, `onChatRecovery` runs while the turn is still live. `recoveryData` is the latest value the turn passed to `this.stash()`, and `createdAt` is when the turn started. Returning `{ continue: false }` ends the turn as interrupted, and `{ persist: false }` discards the partial unless it holds settled tool results. `recoveryKind` describes the partial the hook was shown: if the hook discards it, or it holds nothing Think persists, the user's message is the latest message again and Think retries that turn instead of continuing. A `chat()` caller receives `onInterrupted()` for the stalled attempt, because the recovered answer arrives later through the transcript rather than through its callback.

Override `onChatRecovery` when you need provider-specific recovery, such as retrieving a stored OpenAI Responses result instead of issuing a new model call:

```typescript
import type {
  ChatRecoveryContext,
  ChatRecoveryOptions
} from "@cloudflare/think";

export class MyAgent extends Think<Env> {
  override chatRecovery = {
    maxAttempts: 10,
    terminalMessage: "The assistant was interrupted. Please try again."
  };

  override async onChatRecovery(
    ctx: ChatRecoveryContext
  ): Promise<ChatRecoveryOptions> {
    console.log("Recovering chat turn", ctx.incidentId, ctx.attempt);
    return {}; // persist partial output and continue/retry when possible
  }
}
```

The same recovery events are available through `agents/observability` on the `chat` channel. Transcript repairs are emitted on the `transcript` channel.

#### A server tool a restart cut off

A server tool whose call a restart cut off is not run again by default. When the turn recovers, the model is told the call was interrupted and may or may not have taken effect, and it decides what to do next. This keeps a payment, an email or any other side effect from happening twice without the model knowing.

A tool that is safe to run twice, such as a read or an idempotent write, can opt into running again after a restart. Mark it with `recovery: "rerun"`:

```typescript
import { tool } from "ai";
import { z } from "zod";

export class MyAgent extends Think<Env> {
  getTools() {
    return {
      lookup: {
        ...tool({
          description: "Look up an order",
          inputSchema: z.object({ id: z.string() }),
          execute: async ({ id }) => this.env.ORDERS.get(id)
        }),
        recovery: "rerun"
      }
    };
  }
}
```

Calls the conversation moved past (an approval that was never given, an approved call that never ran, a client tool that was never answered) are repaired as described below; `recovery` does not change them.

#### Repairing interrupted tool calls

When a turn is interrupted mid-flight, the transcript can contain a tool call with no settled result. Before the next provider call, Think repairs each such call so the model does not silently re-run it and the provider does not reject the transcript with `AI_MissingToolResultsError`. The default flips the interrupted call to an errored tool result, so the record survives and conversion still has a tool result for it.

This covers a client tool call or approval request the user never answered before sending a new message, and a call the user approved that never ran. The error text says which: a client tool "may still have run", an unanswered approval "did not run". A result that arrives for a settled call is ignored, so make a client tool with side effects safe to run twice. A continuation turn keeps the calls in the message it continues that a client can still answer. While there is one, `continueLastTurn()` changes nothing and returns `{ requestId: "", status: "skipped", reason: "awaiting-client" }` without calling the model, and the client's answer starts the continuation.

The same repair removes the reasoning a reply ends in. A reply cut off right after the model's reasoning would otherwise fail every later request on Anthropic, which rejects an assistant message whose final block is a thinking block.

A reply that holds nothing once that reasoning is gone (it was cut off while the model was still reasoning) is not stored, and one that is already stored is removed. Refer to [A reply that holds nothing](../agents/client-tools-continuation.md#a-reply-that-holds-nothing).

Override `repairInterruptedToolPart` to customize the repaired shape. The common case is a client-resolved tool — for example an `ask_user` question that has no server `execute` and is normally answered by the user's next message. Converting it to a plain text part lets the model treat it as ordinary conversation rather than a tool error, and keeps the question verbatim through compaction:

```typescript
import type { UIMessage } from "ai";

export class MyAgent extends Think<Env> {
  protected override repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number] {
    const record = part as Record<string, unknown>;
    if (record.type === "tool-ask_user") {
      const input = record.input as { prompt?: string } | undefined;
      if (input?.prompt) {
        return { type: "text", text: input.prompt };
      }
    }
    return super.repairInterruptedToolPart(part);
  }
}
```

This runs during transcript repair — before the repaired transcript is persisted and sent to the model — so the conversion shapes the current turn, not just the next one. The `input` is already normalized to a valid object. A returned tool part must carry a settled result (`output-available`, `output-error`, or `output-denied`); returning a non-tool part such as text is also fine.

### Context-window overflow recovery

[Compaction](https://github.com/cloudflare/agents/blob/main/docs/agents/sessions.md#compaction) is checked **between turns** — `compactAfter()` runs after each `appendMessage()`. But a single long, tool-heavy turn grows the prompt step by step inside one `streamText` loop and can exceed the model's context window **mid-turn**, before the next pre-turn check. The provider then rejects the request (`"prompt is too long"`, `context_length_exceeded`), and the turn would otherwise die terminally.

Think recovers from this with two opt-in, provider-agnostic layers, both configured through the `contextOverflow` property. Both are off by default, so existing behavior is unchanged. Both reuse your session's compaction function, so they require a `configureSession()` with `onCompaction()` configured. Think recognises the common providers' context-window errors (Anthropic, OpenAI, Google, Bedrock, Mistral, Workers AI) by itself; override [`classifyChatError`](./lifecycle-hooks.md#classifychaterror) to classify errors it does not know, and your classification wins.

**1. Reactive backstop — `contextOverflow.reactive`.** When a turn fails with a context-overflow error, Think discards the truncated partial, runs `session.compact()`, and re-runs the turn from the compacted history. The partial is not persisted: the turn restarts from scratch, so keeping the cut-off assistant message would orphan it beside the recovered answer. It is bounded by `contextOverflow.maxRetries` (default `1`); if compaction cannot shorten history or the budget is spent, the overflow surfaces terminally through `onChatError` with `classification: "context_overflow"` — it never loops or ends silently.

```typescript
import { Think } from "@cloudflare/think";

export class MyAgent extends Think<Env> {
  override contextOverflow = { reactive: true };
}
```

**2. Proactive guard — `contextOverflow.proactive`.** Heads off the provider error before it happens. Before each step, Think reads the previous step's model-reported `usage.inputTokens` (provider-agnostic) and, if it crosses `maxInputTokens * (headroom ?? 0.9)`, compacts in place and feeds the recompacted history into the upcoming step. If a provider omits `inputTokens`, it falls back to `usage.totalTokens` (a safe over-approximation — it compacts slightly early rather than missing the threshold). It compacts at most `proactive.maxCompactions` times per turn (default `1`) — independent of the reactive `maxRetries` budget — so a history that cannot shorten does not compact on every step.

```typescript
import { Think } from "@cloudflare/think";

export class MyAgent extends Think<Env> {
  override contextOverflow = {
    reactive: true,
    // Compact mid-turn once a step approaches 90% of a 200K window.
    proactive: { maxInputTokens: 200_000 }
  };
}
```

Use either layer alone, or both together: the proactive guard avoids most overflows, and the reactive backstop catches any that still slip through (for example, a turn that starts already over budget, or a single tool result so large that compaction cannot help — in which case it terminalizes cleanly). Both apply to every turn entry path (WebSocket, sub-agent `chat()`, and programmatic `saveMessages()` / `submitMessages()`), and both emit a `chat:context:compacted` [observability event](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#chat-context-events).

> A no-op compaction cannot rescue an over-budget turn, so recovery is only as effective as your compaction configuration. For tool-heavy histories, lower the `compactAfter()` threshold and the `keepRecentTokens` budget of your compaction function (see [Sessions](https://github.com/cloudflare/agents/blob/main/docs/agents/sessions.md#compaction)).

For a runnable demo against a real Workers AI model, see [`examples/context-overflow-recovery`](https://github.com/cloudflare/agents/tree/main/examples/context-overflow-recovery).

## Dynamic Configuration

`configure()` and `getConfig()` persist a JSON-serializable config blob in SQLite. It survives hibernation and restarts. Pass the config shape as a method-level generic for typed call sites:

```typescript
type MyConfig = { modelTier: "fast" | "capable"; theme: string };

export class MyAgent extends Think<Env> {
  getModel() {
    const tier = this.getConfig<MyConfig>()?.modelTier ?? "fast";
    const models = {
      fast: "@cf/qwen/qwen3.8-27b",
      capable: "@cf/deepseek-ai/deepseek-v4.1-flash-1017"
    };
    return models[tier];
  }
}
```

| Method                 | Description                                                   |
| ---------------------- | ------------------------------------------------------------- |
| `configure<T>(config)` | Persist a config object (type checked via the method generic) |
| `getConfig<T>()`       | Read the persisted configuration, or null if never configured |

Prefer `state` / `setState` from `Agent` when you want the value broadcast to connected clients. Use `configure` for private, server-side settings.

Expose configuration to the client via `@callable`:

```typescript
import { callable } from "agents";

export class MyAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  @callable()
  updateConfig(config: MyConfig) {
    this.configure<MyConfig>(config);
  }
}
```

## Scheduled Tasks

Use `getScheduledTasks()` when code should create recurring Think turns or
deterministic scheduled handlers. Think reconciles the declarations on startup,
keeps one pending occurrence per task, and arms the next occurrence after each
run.

```typescript
import { Think } from "@cloudflare/think";
import type { ThinkScheduledTasks } from "@cloudflare/think";

export class DigestAgent extends Think<Env> {
  getDefaultTimezone() {
    return "Europe/London";
  }

  getScheduledTasks(): ThinkScheduledTasks {
    return {
      weeklyCommitReport: {
        schedule: "every week on monday at 09:00",
        prompt:
          "Compile all my GitHub commits for the last week and send a concise summary."
      },
      workout: {
        schedule: "every day at 08:00 in Europe/London",
        prompt: "Start my workout."
      },
      customerDigest: {
        schedule: "every day at 09:00",
        timezone: "America/New_York",
        metadata: { workflowName: "customer-digest" },
        retry: { maxAttempts: 3 },
        handler: async ({
          idempotencyKey,
          scheduledFor,
          scheduleKind,
          timezone
        }) => {
          await this.env.DIGEST_WORKFLOW.create({
            id: idempotencyKey,
            params: { scheduledFor, scheduleKind, timezone }
          });
        }
      }
    };
  }
}
```

The DSL supports `every <n> minutes`, `every <n> hours`,
`every day at HH:mm`, `every weekday at HH:mm`, and
`every week on monday,wednesday at HH:mm`. Wall-clock schedules require either
an inline timezone, a task `timezone`, or `getDefaultTimezone()`. If an alarm is
late, Think runs the intended occurrence once and schedules the next future
occurrence; it does not backfill missed runs.

Each task must define exactly one of `prompt` or `handler`. Prompt tasks create a
durable submission with `submitMessages()`. Handler tasks receive
`{ taskId, scheduledFor, scheduledForDate, occurrenceKey, idempotencyKey,
schedule, scheduleKind, timezone, metadata }` and are intended for app-owned
work such as creating a Workflow run or writing a run ledger. Delivery is
at-least-once; use `idempotencyKey` or `occurrenceKey` for your own durable
idempotency.

Declared tasks are armed on the agent that declares them, a sub-agent
included: each sub-agent arms its own, and its root wakes it when one is due.
To run a schedule once for many sub-agents, declare the task on the root.

Each task is one durable job holding its next occurrence. Static declarations reconcile on startup. A changed schedule, timezone or
`retry` re-arms the task from now; a changed prompt, handler or `metadata`
keeps the pending occurrence. If `getScheduledTasks()` reads product-owned data
that can change while the Durable Object is live, call
`internal_reconcileScheduledTasks()` after updating that data. The task `retry`
option retries the prompt or handler action before the failure goes to
`onError()`. The next occurrence is still scheduled after the action succeeds
or exhausts its retries, so failed occurrences do not block future runs.

## Fetch tool

Think can give the model a conservative, **read-only** way to read HTTP resources. It is **off by default**. Set the `fetchTools` property for static config, or call `createFetchTools()` inside `getTools()` for per-tenant/dynamic allowlists (it runs every turn). When configured, Think registers a generic `fetch_url` tool (when a public `allowlist` is provided) plus one `fetch_<name>` tool per binding target, and advertises the capability in the system prompt.

```typescript
export class DocsAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  fetchTools = {
    allowlist: ["https://developers.cloudflare.com/**"],
    bindings: {
      docsApi: {
        binding: this.env.DOCS_API, // a service binding / Fetcher
        description: "Internal docs search API.",
        allowlist: ["/v1/docs/**"],
        headers: { "x-agent": "think" } // fixed, server-side, never model-set
      }
    }
  };
}
```

The model sees named tools — `fetch_url({ url, response?, headers? })` and `fetch_docsApi({ path, response?, headers? })` — rather than one polymorphic tool, so per-target policy is baked into each tool.

**Safety model.** The threat surface is the Workers runtime: reaching loopback/`.internal`/internally bound targets, allowlist-bypass tricks, prompt-injected URLs, credential leakage, and context/storage bloat.

- **Read-only** — `GET` only. Mutations belong in explicit, approval-gated [Actions](#actions), not here.
- **Allowlisted** — every request must match the configured allowlist. URLs are normalized (host lowercased, credentials rejected, paths resolved) before matching, and private/loopback/link-local/`*.internal` targets are blocked for `fetch_url` even if the allowlist is misconfigured.
- **Bounded** — `maxBytes` caps the download, `maxModelChars` truncates the model-facing text (`truncated: true`), and `response: "workspace"` (or `spillToWorkspace: true` in auto mode) writes large or binary bodies to a workspace file so the transcript stays small.
- **Header-safe** — only headers in `modelHeaderAllowlist` (default `accept`, `accept-language`, `range`) may be set by the model; fixed binding headers are server-side only and are stripped on cross-origin redirects.
- **Markdown-first** — a weighted default `Accept` header (`text/markdown` → `text/plain` → `application/json` → `text/html` → `*/*;q=0.1`) nudges content-negotiating endpoints (docs platforms, `llms.txt`-style endpoints) to return clean markdown instead of HTML, while still accepting anything so a strict server never returns `406`. Override per call (the model can set `accept`) or globally via `defaultAccept` (`""` disables it).
- **Redirects** — `followRedirects` (`allowlisted` by default) follows a redirect only when the final URL is still allowlisted; binding targets never follow cross-origin redirects.

Results are structured values (never thrown). Success carries `{ ok: true, status, finalUrl, contentType, bytes, truncated, response, body?/json?/path? }`; failure carries `{ ok: false, code, message, status?, finalUrl? }` where `code` is one of `disallowed_url`, `disallowed_redirect`, `timeout`, `aborted`, `non_2xx`, `unsupported_content_type`, `invalid_json`, `too_large`, `request_failed`. A `tool:fetch` observability event fires on every call, including blocked attempts, for audit.

**Allowlist semantics.** A bare origin (`https://example.com`) matches that origin and every subpath. Patterns are globs — `**` matches any characters (including `/`) and `*` matches any character except `/`; a pattern with an explicit path and no glob matches that path literally (`https://x.com/v1` matches only `/v1`). Matching ignores the query string and fragment (only scheme + host + port + path are compared), though the original query/fragment are still sent. Binding allowlists should be path-based (`/v1/docs/**`). Note that `json` responses are bounded by `maxBytes` (only `text` is truncated by `maxModelChars`), so for large JSON APIs lower `maxBytes` or use `response: "workspace"`.

You do not need new machinery to gate egress per call: `beforeToolCall` can `block` or `substitute` a fetch, and channel `tools(...)` policy can narrow which fetch tools are available.

**When to use what:**

| Capability                       | Use it for                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Fetch tool                       | Reading a known, allowlisted URL or service binding; no code generation                  |
| `createExecuteTool()` (codemode) | Composing/transforming several calls in sandboxed code (`globalOutbound`)                |
| Browser Run (`tools/browser`)    | Rendered pages, auth flows, screenshots, CDP automation                                  |
| Typed tools / `agentTool()`      | Calling a `WorkerEntrypoint`/DO method with a typed schema, or delegating to a sub-agent |

## Session and context

Think splits conversation storage from prompt assembly. [`agents/sessions`](https://github.com/cloudflare/agents/blob/main/docs/agents/sessions.md) stores messages; [context](./context.md) builds the system prompt and records on the session what each turn was sent. Think wires both during `onStart`.

`configureSession()` configures the default session handle: compaction and search.

```typescript
import { Think, Session } from "@cloudflare/think";
import { createCompactFunction } from "agents/sessions";

export class MyAgent extends Think<Env> {
  getModel() {
    /* ... */
  }

  configureSession(session: Session) {
    return session
      .onCompaction(
        createCompactFunction({
          summarize: (prompt) => this.summarize(prompt),
          keepRecentTokens: 20_000
        })
      )
      .compactAfter(100_000);
  }
}
```

`configureContext()` declares the prompt blocks:

```typescript
import type { ContextConfig } from "agents/context";

export class MyAgent extends Think<Env> {
  configureContext(): ContextConfig[] {
    return [
      { label: "soul", provider: { get: async () => "You are helpful." } },
      { label: "memory", description: "Learned facts", maxTokens: 2_000 }
    ];
  }
}
```

A block declared without a `provider` is auto-wired to durable per-agent SQLite, so `memory` above is writable through the `set_context` tool with no extra wiring. The transcript records the system prompt each turn was sent with, so there is nothing to opt into: a cold wake reuses the exact prompt the model already cached. A changed `whenChanged: "remind"` block is delivered once, after the user message of the turn that noticed it, and stays there in later requests. See [Context](./context.md).

The assembled blocks are available as `this.context` once the Lifecycle has started.

### Upgrading from 0.24

- **A tool that finishes after its tab closed keeps its result.** When the browser tab that started a turn closes while a server tool is running, the tool runs to its end and its result is stored. Before, the call was stored as interrupted (an error), although the tool had run. Code that treated such an error as "the tool did not run" now sees the tool's output.

- **A recovered turn keeps its request id and ends once.** When Think recovers a turn after a restart, the reply goes on streaming under the request id it started with, and the tab gets one `done` frame for it at the end. Before, the tab saw the request end as aborted and the recovered reply arrive under a new request id. If your app has its own WebSocket client, do not wait for a new request id after a recovery: keep listening on the original one until its `done` frame.

- **A continued reply is one message.** When a reply goes on after a client tool result, an approval or a durable pause's outcome, the rest is added to the same assistant message; it used to start a second one, and a client tool's continuation moved into it when the turn ended. A UI that counts messages or keys on their ids sees one message per reply. Conversations stored before the upgrade keep their two messages and still render.

- **A waiting submission reads `pending`.** A submission accepted while another turn runs reads `pending` until its own turn starts, as [Programmatic submissions](./programmatic-submissions.md) says. Before, it read `running` from the moment Think picked it up, also while it still waited. Code that treats `running` as "the model is being asked" is now right; `onSubmissionStatus` for one cancelled while it waited reports `pending`, then `aborted`.

- **`cancelSubmission()` says what the submission wrote.** `messagesApplied` is `false` for a submission cancelled before it stored anything, also when a message with the same id was already in the conversation. Before, a message that was already there counted. If you retry on `messagesApplied: false`, that retry now happens in this case too.

- **A submission ends when its recovery hook throws.** If `onChatRecovery` throws while Think recovers a submission's turn after a restart, the submission ends `error`. Before, it stayed `running` for good. A caller waiting on it gets an answer.

- **A reply streaming during the upgrade continues.** If a reply was streaming when your agent was upgraded, Think keeps the text already streamed and continues the reply under the same request id (a submission's reply: under its submission id): at once for a chat turn, and, when the turn was a submission, after a wait of the same length as a redeploy of the previous release takes (seconds to under a minute for an ordinary reply, in our runs).

- **A tab that returns after a reply ended in an error is sent the stored messages.** They hold the partial reply; the error follows. Before, the reply's chunks were replayed first. The screen is the same. A client of your own that rebuilt the reply from replayed chunks reads it from the message list instead.

- **`continueLastTurn()` leaves a waiting call waiting.** While the latest reply waits on a client tool result or an approval, `continueLastTurn()` changes nothing and returns `{ status: "skipped", reason: "awaiting-client" }`; the client's answer starts the continuation. Before, it called the model again and the waiting call ended as an error. If you called it to move such a reply on, answer or reject the call instead.

- **`this.context` is a `Context`.** It takes every call it took before (`getBlock`, `setBlock`, `appendToBlock`, `addBlock`, `removeBlock`, `reminder`, `freezeSystemPrompt`, `refreshSystemPrompt`, `tools`). If your code names its type, write `Context` where it says `ContextBlocks`; both come from `agents/context`. Nothing else changes.

- **`recovery: "rerun"` is new.** A server tool whose call a restart cut off is not run again, as before: the call is stored as an error and the model is told it was interrupted. A tool that is safe to repeat can now opt into running again; see [A server tool that a restart cut off](#a-server-tool-a-restart-cut-off).

- **Rate limits and provider outages are retried.** Think reads a provider's 429, 408, 5xx or 529 itself and retries the turn within the `chatRecovery` budget, honouring `Retry-After` up to 60 s. Before, such a turn ended with the error unless `classifyChatError` named it. To fail one at once, return `"fatal"` for it from `classifyChatError`.

- **`saveMessages()` on a turn that stalls.** It resolves when recovery has finished the reply, with how it ended. Before, it resolved `aborted` at the stall while recovery went on to finish the reply.

- **A request delivered twice while its reply streams is answered once.** Before, it was answered twice.

- **An old durable pause is dropped.** A durable pause that has waited for its approval longer than `actionPendingApprovalTtlMs` (30 days by default) is dropped when the agent starts; 0.24 kept it across a restart. Set it to `false` to keep them. See [Actions](./actions.md).
- **The current AI SDK 7.x releases.** Think's Workers and React tests pass on `ai` 7.0.187 and `@ai-sdk/react` 4.0.192 (the newest when this was measured); its recorded messenger replays were not run on them. On them 0.24 left a paused `execute` execution `input-available` after an approval or a rejection, and `chat()` client tools failed over RPC. Both work on this release.

#### Rolling back

You can roll back to the previous release (`agents` 0.34, `@cloudflare/ai-chat` 0.12, `@cloudflare/think` 0.24; measured on their latest patch versions) and forward again, more than once; roll all three packages back together. The previous release starts and serves each time.

- **Nothing the previous release wrote is lost or offered twice.** An approval it asked for, a submission it accepted, a sub-agent's run it started, and a keyed action or a schedule it recorded: when this release answers, finishes or runs one of them, it is settled for the previous release too. No approval is offered twice and no approved tool runs twice.
- **What only this release knows waits for it.** A durable pause or a submission made on this release is not seen by the previous one and is there again after the roll-forward. A turn that was running at the moment of the rollback is not continued or ended by the previous release, and a returning tab is told there is nothing to resume; after the roll-forward a turn that was running at the rollback is finished once: a reply that was streaming or waiting to retry, and a turn that was running an agent tool (its cut tool call is stored as an error). The exception: if the user sent a newer message on the previous release during the rollback, whether or not it was answered there, that cut turn is given up and the conversation goes on from the newer exchange. It is reported through `onChatError`, once; `onChatResponse` is not called for it. A tab that was offered that request is sent its end with outcome `error`; a tab that connects later is told there is nothing to resume. If the turn was a submission, `inspectSubmission()` reads `error`.

Seven limits:

- This release rebuilds the table that holds compactions; the previous release works with it.
- On an agent that was created on this release, a keyed action that ran can run again if its key reaches the previous release after a rollback.
- After a rollback, a sub-agent's scheduled tasks (`getScheduledTasks()`) resume on the previous release the next time that sub-agent is used; until then an idle sub-agent's tasks do not fire there. The root's own tasks carry on, nothing is lost and nothing runs twice, and after the roll-forward they carry on without a call.
- After a rollback and roll-forward, an idle agent whose only due work is a reply that was cut finishes that reply the next time it is used; an agent with other due work finishes it by itself. On an ordinary upgrade it is finished right after the deploy.
- A schedule that a sub-agent made on this release does not run on the previous release. After the roll-forward it runs once, without a call to that sub-agent, once its parent agent has run again: a one-off that fell due runs once, and a recurring one catches up once and then runs on time. A root agent's schedules run on the previous release as usual.
- A fiber that was started under a key on this release runs once more on the previous release if the same key is used there during a rollback. This release is not affected.
- A submission that was running when you upgraded is answered by this release only. If you roll back before it has finished, `inspectSubmission()` on the previous release reads its status as `carried` (a status the previous release's types do not list), and a `cancelSubmission()` made there changes nothing. After the roll-forward it is answered once. If you stay on the previous release, submit it again under a new `submissionId` and `idempotencyKey`: a retry that reuses either one queues nothing. If you roll forward later, the carried submission is answered as well.

An agent that upgraded reads 36 more rows at each start than an agent created on this release, until a later release removes the previous release's tables; its first start after the upgrade carries the old rows over once.

### Upgrading from 0.17

A subclass written against 0.17 keeps compiling and running. `configureSession(session)` still accepts the `withContext()` / `withCachedPrompt()` chain, and `this.session` still carries the context methods (`addContext`, `getContextBlock`, `replaceContextBlock`, `refreshSystemPrompt`, `freezeSystemPrompt`, `tools()`), which now forward to `this.context`. They are deprecated; move blocks into `configureContext()` and read `this.context` at your own pace. Blocks from both hooks are merged, `configureContext()` first.

Two things do change on upgrade:

- **Storage migrates on first wake and cannot be rolled back.** Each Durable Object lifts its `assistant_*` tables into `cf_agents_session_*`, verifies every row, and drops the old tables. An object that has woken on this version has an empty conversation if you roll back; rolling forward again is safe. Canary the deploy if you need a rollback path.
- **Hydration has no message-count floor.** `hydrationByteBudget` (now 32 MiB) is a hard ceiling that charges each row its stored size plus attachments, so a run of very large messages can hydrate fewer than four. `getHistory()` still reads the full path.

Annotate a `configureSession` override with `Session` imported from `@cloudflare/think`. The `Session` class exported by `agents/sessions` is the raw storage handle and is not assignable to Think's.

`sessionAttachments` is gone (Sessions stores media out of the row on its own), `MediaEvictionConfig.externalizeToWorkspace` is ignored (bytes are always preserved), and the workspace is now a `@cloudflare/computer` Workspace (`ThinkWorkspace`).

Think's `this.messages` getter reads directly from the Session tree. Compaction overlays and search are handled by Sessions.

### Message storage

Sessions stores MESSAGES; it is not a file store. A message rides in one SQLite row until its serialized JSON exceeds the 7.9 MB row budget; a message larger than that is split across continuation rows and reassembled on read, byte for byte. Nothing is truncated and no message is too large to store, so there is no size error to handle and nothing to configure. Splitting never reclaims database space — the continuation rows live in the same Durable Object as the message — and Sessions imposes no upper bound on a single message, so a Durable Object's 10 GB ceiling is the real bound on how much one conversation can hold and bounding untrusted input is the application's job. Files belong in the Workspace; put a reference to one in the message. This is a storage detail: it is invisible to the model, and it is unrelated to media eviction.

### Media eviction

Media eviction is a different concern: a context-window technique, not a storage one. Sending a screenshot the model has already looked at back through the context on every subsequent turn is pure cost, so once a message has aged past `mediaEviction.keepRecentMessages` (8 by default) on the active path, Think takes the media out of the conversation and leaves a marker in its place:

```
[evicted image/png, 812004 bytes; preserved at /workspace/attachments/evicted/msg_01H8-0.png]
```

The bytes are written to the Workspace at that path, raw and with their real mime type — not as a `data:` URL string. The workspace `read` tool recognises `image/*`, so when the agent decides it needs to look at the picture again it reads the path out of the marker and the actual image goes back into context. Eviction is visible to the model and lossy on purpose; nothing reconstructs it behind the model's back.

Passes are bounded (`maxRowsPerPass`, 64 by default) and run in the background after a turn or a hydration read, rescheduling themselves while a backlog remains. Only payloads of at least `minPartBytes` are evicted, and `keepRecentMessages` is clamped to the four messages the model replays at full fidelity, so eviction can never rewrite content the model is still reading. The eviction cutoff moves in the same `truncationStep` steps as read-time truncation, so evicting media does not rewrite the prompt prefix on turns where truncation leaves it alone; media can stay in up to `truncationStep - 1` messages past `keepRecentMessages`. Once a row is rewritten, the Sessions attachment reference is dropped and the blob is reaped: the bytes exist in exactly one place, the Workspace file.

`mediaEviction: false` keeps aged media in the conversation, so the model keeps seeing it. It does not change where Sessions keeps the bytes — a large payload may still be stored as a pointer, which is unobservable.

Startup hydration reads a recent window bounded by `hydrationByteBudget` (32 MiB by default). The budget charges each row its stored bytes plus the attachment bytes it re-inflates, so it bounds isolate memory rather than the on-disk footprint.

### Prompt caching

Providers cache on a byte-identical prompt prefix, so a request only reads the cache up to the first byte that differs from an earlier request. Think keeps that prefix stable: the transcript records the system prompt and every context change where it was delivered, and each turn's first model request extends the previous request unless one of the context-reduction mechanisms rewrote history. Each mechanism rewrites the prefix on a bounded schedule:

| Mechanism            | What it rewrites                                                                   | How often the prefix changes                |
| -------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------- |
| Read-time truncation | Tool outputs over 500 characters and text over 10,000 characters in older messages | Once every 8 messages (about every 4 turns) |
| Media eviction       | An aged file part becomes a marker                                                 | With the read-time truncation cutoff        |
| Compaction           | A span of older turns becomes one summary                                          | Once per compaction                         |

Read-time truncation keeps at least the 4 most recent messages at full fidelity and cuts the rest at a multiple of 8 messages, so between cuts up to 11 recent messages stay whole. A cutoff that moved every turn would rewrite a message near the end of the prefix on every turn. In a 16-turn run with a 4,000-character tool output per turn, and cached input billed at a tenth of fresh input, that cost about twice as much as sending the untruncated history. Cutting every 8 messages brings it close to the untruncated cost while still bounding the context.

The extra full-fidelity messages cost context. For a model with a small context window, set `truncationStep` to cut more often, or to `1` to cut every turn and keep only the 4 most recent messages whole:

```ts
import { Think } from "@cloudflare/think";

export class SmallModelAgent extends Think<Env> {
  truncationStep = 1;
}
```

Set `truncationStep` to `Infinity` to turn read-time truncation off: older messages are never cut, and the prefix only changes on media eviction or compaction. Pair it with compaction so the context stays bounded.

A compaction threshold that the compacted history still exceeds compacts on every append, which rewrites the summary every turn. Set `compactAfter()` well above the size of a summary plus the recent messages it keeps.

`hydrationByteBudget` does not affect caching while the transcript fits in it. Its 32 MiB default is larger than any model's context window, so this holds unless large attachments fill the budget. Once the transcript exceeds the budget, the hydrated window starts later as messages are added, which rewrites the start of the prompt. Media eviction keeps a transcript with large attachments under the budget.

## Package Exports

| Export                                  | Description                                                   |
| --------------------------------------- | ------------------------------------------------------------- |
| `@cloudflare/think`                     | `Think`, `Session`, `Workspace`, `skills` namespace           |
| `@cloudflare/think/messengers`          | Messenger contracts, Chat SDK bridge, state agent, delivery   |
| `@cloudflare/think/messengers/telegram` | Telegram messenger provider and delivery helpers              |
| `@cloudflare/think/workflows`           | `ThinkWorkflow`, `step.prompt()` — Workflow prompts           |
| `@cloudflare/think/tools/fetch`         | `createFetchTools()` — opt-in allowlisted HTTP reads          |
| `@cloudflare/think/tools/execute`       | `createExecuteTool()` — sandboxed code execution via codemode |
| `@cloudflare/think/tools/extensions`    | `createExtensionTools()` — LLM-driven extension loading       |
| `@cloudflare/think/extensions`          | `ExtensionManager`, `HostBridgeLoopback` — extension runtime  |

## Upgrading to a Computer workspace

Think's workspace is a `Workspace` from [`@cloudflare/computer`](https://github.com/cloudflare/computer), which replaces `@cloudflare/shell`:

- Install `@cloudflare/computer`; it is a peer dependency. Import `Workspace` from it rather than from `@cloudflare/think`.
- `workspace` is typed `ThinkWorkspace`, which needs only `workspace.fs`. `WorkspaceLike` is gone.
- The default Workspace lives on the agent's own storage and has no execution backends. Override `workspace` with `new Workspace({ storage: this.ctx.storage, ... })` to add backends, mounts, or git.
- Think writes its own files under `/workspace`: evicted media under `/workspace/attachments/evicted/` and fetched responses under `/workspace/fetched/`. `skills.workspace()` reads skills from `/workspace/.agents/skills`.
- The execute tool's `state` option and `state.*` namespace are removed. Pass `createAITools({ workspace: this.workspace })` as `tools` to give sandboxed code the workspace.
- The workspace tools are `@cloudflare/computer`'s `createAITools`: `read`, `ls`, `find`, `grep`, `write`, `edit`, and `delete`, plus `exec` when the Workspace has backends. `list` is now `ls`. `exec` offers every backend the Workspace has.
- `workspaceBash`, `createWorkspaceTools`, and `@cloudflare/think/tools/workspace` are removed, with no replacement. There is no in-process `bash` tool: add a backend to the Workspace to get `exec`. To change a built-in tool, return a same-name tool from `getTools()`; to hide tools for a turn, return `activeTools` from `beforeTurn`.
- Every Think agent has `__getWorkspaceStub()`, so `getWorkspace(stub)` and the Worker shell backend can reach a Workspace it owns.
- Image and PDF reads stored by the old `read` tool replay as an error asking the model to read the file again.
- Agent Skills (`agents/skills`) accept only a Computer Workspace, for both `skills.workspace()` and `skills.runner({ workspaceInstance })`. Relative paths in skill scripts resolve against `/workspace`.

Files a Shell Workspace stored are not moved. [Migrating to `@cloudflare/computer`](../shell/migrating-to-computer.md) documents both storage schemas and a copy script.

## Dependencies

Peer dependencies you provide:

| Package                  | Required | Notes                            |
| ------------------------ | -------- | -------------------------------- |
| `agents`                 | yes      | Cloudflare Agents SDK            |
| `ai`                     | yes      | Vercel AI SDK v7                 |
| `zod`                    | yes      | Schema validation (v4)           |
| `@cloudflare/computer`   | yes      | Workspace and workspace tools    |
| `@chat-adapter/telegram` | optional | Required for Telegram messengers |

Bundled with `@cloudflare/think`:

| Package                | Notes                                    |
| ---------------------- | ---------------------------------------- |
| `@cloudflare/codemode` | Code execution for `createExecuteTool()` |

The Agent Skills parser, sources, and script runner live in
[`agents/skills`](https://github.com/cloudflare/agents/blob/main/packages/agents/AGENTS.md) (so the script runner pulls
`just-bash` through `agents`, not Think).

## Docs

- [Getting Started](./getting-started.md) — Build a Think agent step by step
- [Lifecycle Hooks](./lifecycle-hooks.md) — `beforeTurn`, `beforeStep`, `onStepFinish`, `onChunk`, `onChatResponse`, and more
- [Tools](./tools.md) — Workspace tools, code execution, extensions
- [Context](./context.md) — Context blocks, memory, and what the model is sent (experimental)
- [Actions](./actions.md) — Server actions with idempotency, approvals, authorization, and reply attachments
- [Channels](./channels.md) — Per-channel policy, channel selection, and out-of-band notices
- [Messengers](./messengers.md) — Chat SDK messenger ingress and delivery
- [Client Tools](./client-tools.md) — Browser-side tools, approvals, and concurrency
- [Sub-agents and Programmatic Turns](./sub-agents.md) — RPC streaming, `saveMessages`, recovery
- [Multi-chat Applications](./multi-chat.md) — a per-user directory with one Think agent per conversation, sharing a workspace and MCP servers
- [Programmatic Submissions](./programmatic-submissions.md) — durable acceptance, idempotent retry, cancellation, and status inspection
- [Workflows](./workflows.md) — `ThinkWorkflow`, `step.prompt()`, structured output, and long-running workflow steps
