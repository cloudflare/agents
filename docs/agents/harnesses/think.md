---
title: Think harness (Experimental)
pcx_content_type: reference
description: Run Think's agent loop in a Durable Object with the experimental ThinkHarness lifecycle capability. Durable transcripts and turns that survive eviction.
---

`ThinkHarness` runs Think's agent loop as a Lifecycle capability. It has the same shape as the [Pi harness](./pi.md): `harness.prompt()`, `harness.sessions` and `harness.session(id)`. The engine is the AI SDK. The harness owns its storage, so you install only the harness:

- Each session's transcript is kept as AI SDK `UIMessage`s, in the same tables the `Sessions` capability uses.
- The output of a model call is kept while it streams, in the same tables the `Streams` capability uses.
- Each operation is a run of a [Tasks](../tasks.md) instance the harness installs with itself, apart from any `Tasks` your object has. A session's operations run one at a time, in the order they were submitted, and a run's wake brings the object back after an eviction.

It is experimental. The API may change in any release.

## Create the harness

Install the harness on the Lifecycle:

```ts
import { DurableObject } from "cloudflare:workers";
import { tool } from "ai";
import { z } from "zod";
import { ThinkHarness } from "agents/harness/think";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/ai-sdk";

export class Assistant extends DurableObject<Env> {
  ai = createAI({ binding: this.env.AI });

  harness = new ThinkHarness({
    model: this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    system: "You are a helpful assistant.",
    tools: {
      weather: {
        ...tool({
          description: "Get the weather for a city",
          inputSchema: z.object({ city: z.string() }),
          execute: async ({ city }) => `Sunny in ${city}`
        }),
        // Safe to run again if an eviction cuts a call short.
        recovery: "rerun"
      }
    }
  });

  lifecycle = Lifecycle.install(this).use(this.harness);

  async ask(prompt: string) {
    const result = await this.harness.prompt(prompt);
    return result.status === "done" ? result.text : result.reason;
  }
}
```

On an `Agent`, call `this.lifecycle.use(this.harness)` in the constructor. Do not also install a `Sessions` capability that writes the harness's sessions: the harness caches what it wrote.

| Option                 | What it is                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                | Required. An AI SDK `LanguageModel`, or a function of `{ session }` that returns one.                                                                                       |
| `system`               | The system prompt, or a function of `{ session }`.                                                                                                                          |
| `tools`                | An AI SDK `ToolSet`, or a function of `{ session }`. Tools with `execute` run on the server. Tools without it run on a client. A server tool may carry `recovery: "rerun"`. |
| `maxSteps`             | Most model calls one operation makes. Default 10.                                                                                                                           |
| `toolApproval`         | Decide per call whether a tool needs approval. A tool's own `needsApproval` also applies.                                                                                   |
| `recovery`             | The budget for recovering interrupted work: `maxAttempts`, `stallTimeoutMs`. Refer to [Recovery](#recovery).                                                                |
| `reservedMetadataKeys` | Message-metadata keys only the server may write; stripped from input submitted with `source: "client"`.                                                                     |
| `configureSession`     | Called with each session's `Session` handle the first time the harness uses it. Set compaction here with `onCompaction()` and `compactAfter()`.                             |
| `hooks`                | Callbacks into the turn loop. Refer to [Hooks](#hooks).                                                                                                                     |
| `extensions`           | Shipped extensions, such as Code Mode. Refer to [Code Mode](#code-mode).                                                                                                    |

## Submit and wait

```ts
const session = this.harness.session(); // the root session, id ""

// Durable before the model runs. The same operationId twice returns the same receipt.
const receipt = await session.submit("Summarize the README", {
  operationId: requestId
});
const result = await session.wait(receipt.operationId);

// Or both in one call, with the transcript after it.
const response = await session.prompt("Hello");
if (response.status === "done") {
  console.log(response.text, response.messages.length);
} else {
  console.log(`No answer: ${response.reason}`);
}
```

`submit()` accepts a string, a `UIMessage` or an array of them, the shared harness input `{ parts }`, or a tool answer. A submission made while the session is busy waits its turn. Steering the running turn is not supported: `whenBusy: "steer"` throws `SteerNotSupportedError`.

| Method                       | What it does                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit(input, options)`     | Durably queue input. Returns `{ operationId, session, accepted }`.                                                                                                                           |
| `prompt(input, options)`     | `submit`, then `wait`, then the transcript.                                                                                                                                                  |
| `wait(operationId, signal?)` | Resolve when the operation settles: `done` with `text`, or `unanswered` with a `reason`.                                                                                                     |
| `inspect(operationId)`       | The operation's status, or `undefined`.                                                                                                                                                      |
| `chat(input, callback)`      | Stream the answer to `onStart`, `onEvent(json)`, then `onDone` or `onError`, like Think's `chat()`.                                                                                          |
| `abort(operationId?)`        | Withdraw a queued operation or abort a running one. With no id, everything open in the session.                                                                                              |
| `regenerate(messageId?)`     | Answer a user message again, as a new branch. `Session.getBranches()` still reads the earlier answers.                                                                                       |
| `continue()`                 | Call the model again to continue the latest message.                                                                                                                                         |
| `reset(handoff?)`            | Abort everything and clear the transcript, optionally leaving a system note.                                                                                                                 |
| `messages()`                 | The active transcript.                                                                                                                                                                       |
| `pending()`                  | Operations not settled yet, oldest first.                                                                                                                                                    |
| `subscribe(listener)`        | Live events in the AI SDK's vocabulary: chunks, persisted messages, operation status, run start and end, reset, and `transcript` (deleted messages or a compaction; re-read the transcript). |
| `inFlight()`                 | The running operation and its model call's chunks so far, including chunks an eviction left in storage.                                                                                      |
| `watch()`                    | The shared harness interface's watch, so a Channels host can serve the session.                                                                                                              |

`harness.sessions` has `create()`, `fork(from)` and `list()`. A fork copies the source session's active path.

A session also reads and shapes its transcript:

| Method                     | What it does                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `branches(messageId)`      | The answers to a message, its children in the tree. A regenerated answer is a branch beside the others. |
| `search(query, { limit })` | Full-text search over the session's messages.                                                           |
| `compact()`                | Summarize older messages with the compaction function set in `configureSession`.                        |

`configureSession` receives each session's `Session` handle from `agents/sessions`, for compaction settings and for writing messages without starting a turn. Those writes still reach `subscribe()` listeners and `ThinkChat` clients: an append or update as a `message` event, a deletion or compaction as a `transcript` event.

## Tools, approvals and client tools

The harness runs every server tool call itself. The model only sees tool definitions, so each model call ends at its tool calls. The harness then runs those calls in parallel and calls the model again with their results. All of this stays in one assistant message.

A call that needs approval is recorded as `approval-requested` and the operation settles. Submit the answer to continue:

```ts
await session.submit({ type: "approval", approvalId, approved: true });
await session.submit({
  type: "tool-result",
  toolCallId,
  result: { ok: true, output: "42" }
});
```

A client tool call works the same way: the operation settles with the call `input-available`, and the client's result continues the turn. Pass `autoContinue: false` with an answer to record it without continuing. Tool schemas a browser sends are kept with the session through `submit(..., { clientTools })`.

Input submitted with `source: "client"` is untrusted:

- It may only add `user` messages. Any other role ends the operation `unanswered` with reason `client_role`.
- A message whose id is already stored, on any branch, is dropped rather than rewritten.
- A client tool with the name of a server tool replaces it for that turn, as on Think: the client's tool runs.
- A tool result answers only a client tool. A result for a server tool call ends `unanswered` with reason `not_client_tool`, so a server tool's result always comes from running it under its approval policy.

## Code Mode

`codemode()` from `agents/harness/think/extensions` gives the model one `code` tool. The model writes a JavaScript async arrow function, and the other server tools become functions the script calls, such as `await tools.weather({ city: "Lisbon" })`. Each call is a recorded step of the turn, with the tool hooks and approvals: a call that needs approval parks the script, and once it is approved the script runs again from the top with the calls it already made answered from their records. Call the functions in a fixed order: after an approval or a restart the script runs again, and a call made in another order than before is not run. Install it through the `extensions` option, with `@cloudflare/codemode` installed:

```ts
import { DurableObject } from "cloudflare:workers";
import { tool } from "ai";
import { z } from "zod";
import { ThinkHarness } from "agents/harness/think";
import {
  CodemodeSandbox,
  codemode,
  sandboxExecutor
} from "agents/harness/think/extensions";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/ai-sdk";

// The sandbox class, exported from the Worker entry.
export { CodemodeSandbox };

export class Assistant extends DurableObject<Env> {
  ai = createAI({ binding: this.env.AI });

  harness = new ThinkHarness({
    model: this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
    tools: {
      weather: tool({
        description: "Get the weather for a city",
        inputSchema: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`
      })
    },
    extensions: [
      codemode({
        executor: sandboxExecutor(
          this.env.CODEMODE_SANDBOX,
          this.ctx.id.toString()
        ),
        // Tools the model still calls directly, besides `code`.
        direct: ["weather"]
      })
    ]
  });

  lifecycle = Lifecycle.install(this).use(this.harness);
}
```

`sandboxExecutor` runs each script in a `CodemodeSandbox` Durable Object, one per agent, so a script that computes for a while holds that object and not the agent. The sandbox loads the script into a dynamic Worker, so it needs a Worker Loader binding named `LOADER`. Export the class from your Worker entry, and declare it:

```typescript
// cloudflare.config.ts
const worker = defineWorker({
  // ...
  exports: {
    // ...your agent's export
    CodemodeSandbox: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      LOADER: bindings.workerLoader(),
      CODEMODE_SANDBOX: bindings.durableObject({
        worker,
        exportName: "CodemodeSandbox"
      })
    }
  }
});
```

Any `Executor` from `@cloudflare/codemode` works too, for example a `DynamicWorkerExecutor` that runs scripts from the agent's own isolate. `codemode()`, `CodemodeSandbox` and `sandboxExecutor` are experimental.

## Recovery

Every step of a turn reads only durable state, so a restarted object continues where the last write left off.

- **During a model call.** Chunks are written to a stream as they arrive. When the call ends, the harness persists the message and deletes the stream in one SQLite transaction. After an eviction, the harness rebuilds the partial message from the stream, keeps it, and calls the model again to continue the same message. Tool calls whose input never finished streaming are dropped.
- **During a tool call.** Each server tool call is a step of its operation's run, recorded before the tool runs; the step writes the tool's result to the transcript. After an eviction, a call whose step started and has no result was cut short. A tool that carries `recovery: "rerun"` runs again. Any other tool (`"report"`, the default) has the call recorded as failed with an "interrupted" error and the model decides what to do. Use `rerun` only for tools that are safe to repeat.
- **Budget.** `recovery.maxAttempts` (default 10) counts interruptions without progress. A finished model call or tool call resets the count. Past the budget the operation settles `unanswered` with reason `interrupted`. A provider failure that can be retried backs off before every retry, the first included: one second, doubling up to 30 seconds, each spread over the upper half of its delay (so the first retry waits between half a second and a second). The delays are not configurable. A provider's `Retry-After` is honoured up to a minute.
- **Stalls.** With `recovery.stallTimeoutMs` set (default `0`, off), a model stream that sends nothing for that long is treated as interrupted. It is tried again at once, without a backoff.
- **Memory limits.** A turn run from the alarm counts against the Lifecycle's alarm memory-limit breaker, so a turn that keeps running out of memory is backed off. When the breaker seals, the running operation is settled `unanswered` with reason `out_of_memory`, keeping any partial answer, rather than run again.
- **Abort.** `abort()` settles the operation `unanswered` with reason `aborted` (`withdrawn` for one that had not started) and keeps its partial answer. The next queued operation starts after that answer is in the transcript.

## Hooks

| Hook             | When                                                                                                                                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beforeTurn`     | Before every model call. Return `model`, `system`, `messages`, `activeTools`, `toolChoice`, `providerOptions`, `maxOutputTokens` or `temperature`.                                                                                                    |
| `beforeToolCall` | Before each server tool call. Return `{ action: "block", reason }`, `{ action: "substitute", output }`, or `{ action: "run", input }`.                                                                                                                |
| `afterToolCall`  | After each server tool call, with its result.                                                                                                                                                                                                         |
| `onStepFinish`   | After each model call's message is persisted.                                                                                                                                                                                                         |
| `onChunk`        | For each UI chunk the model streams.                                                                                                                                                                                                                  |
| `onTurnEnd`      | After an operation settles.                                                                                                                                                                                                                           |
| `onError`        | Observe a model call's error.                                                                                                                                                                                                                         |
| `classifyError`  | Return `fail`, `retry`, or `context-overflow`. Without it, a 429, a 408, a 5xx and a platform transient are `retry`, everything else `fail`. `classifyContextOverflow` matches the common providers' overflow errors and retries platform transients. |
| `onRecovery`     | Return `continue` or `abandon` for an interrupted model call, or `{ continue, persist }`: `persist: false` drops what it streamed, unless that holds a settled tool result.                                                                           |

`beforeTurn` runs before every model call because a turn makes several, and after an eviction the harness has no memory of what an earlier call returned. On `context-overflow` the harness compacts the session with its compaction function and calls the model again, once.

## Serve useAgentChat

`ThinkChat` speaks Think's chat WebSocket protocol for one session, so `useAgentChat` works unchanged. It also answers `GET …/get-messages`:

```ts
import { ThinkChat } from "agents/harness/think";
import { WebSockets } from "agents/websockets";

webSockets = new WebSockets();
chat = new ThinkChat({ harness: this.harness, webSockets: this.webSockets });

lifecycle = Lifecycle.install(this)
  .use(this.harness)
  .use(this.webSockets)
  .use(this.chat);
```

It handles chat requests (`submit-message` and `regenerate-message`), cancel, clear, client tool results, approvals, and stream resume after a reconnect or an eviction.

The tabs are served by the same chat module that serves `Think` and `AIChatAgent`, so they behave the same way:

- A request that fails ends with `error: true` and the error's text.
- A tab that was away when its request ended is told how it ended when it comes back.
- A tab that reconnects during a reply, also after the Durable Object restarted, is replayed what the reply had stored and then follows it live.
- A tab's request is not an operation once it has ended: `session.wait(requestId)` answers `not_found`. Start the turn with `session.submit()` when you need to inspect it afterwards.

In a sub-agent, `ThinkChat` serves the tabs connected to that sub-agent through its parent: their frames reach them, and their requests run on the sub-agent's own sessions.

## Compared with Think

`Think` from `@cloudflare/think` runs on `ThinkHarness`: it installs one on its Lifecycle and maps its own methods and hooks onto it. The root session is Think's conversation, stored in the same Sessions and Streams tables. Use Think when you want its batteries (workspace tools, actions, agent tools, messengers, scheduled tasks). Use `ThinkHarness` directly when you want the turn loop and nothing else, or more than one session in an object.

This table maps Think's names to the harness's:

| Think                                                                      | ThinkHarness                                               |
| -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `getModel()`, `getSystemPrompt()`, `getTools()`                            | `model`, `system`, `tools` options                         |
| `beforeTurn`, `beforeToolCall`, `afterToolCall`, `onStepFinish`, `onChunk` | Hooks of the same names                                    |
| `beforeStep`                                                               | `beforeTurn`, which runs before every model call           |
| `onChatResponse`, `onChatError`, `classifyChatError`                       | `onTurnEnd`, `onError`, `classifyError`                    |
| `onChatRecovery`, `chatRecovery`                                           | `onRecovery`, `recovery`                                   |
| `submitMessages`, `waitForSubmission`, `inspectSubmission`                 | `submit`, `wait`, `inspect`                                |
| `saveMessages`, `runTurn`                                                  | `prompt`                                                   |
| `chat(message, callback)`                                                  | `session.chat(input, callback)`                            |
| `cancelChat`, `cancelSubmission`, `cancelAllChats`                         | `abort(operationId)`, `abort()`                            |
| `continueLastTurn`, regeneration                                           | `continue()`, `regenerate()`                               |
| `clearMessages`, `getMessages`, `messages`                                 | `reset()`, `messages()`                                    |
| `configureSession`, compaction                                             | `configureSession`                                         |
| `useAgentChat` protocol                                                    | `ThinkChat`                                                |
| One conversation per Durable Object                                        | Many sessions per object, with `create`, `fork` and `list` |

Not supported, in the harness or in Think:

- Steering a running turn. `submit()` throws `SteerNotSupportedError` for `whenBusy: "steer"` rather than queue the input as a follow-up.

Think has these and `ThinkHarness`, used directly, does not. Think builds them on top of the harness, some through options of the harness that are internal and not part of its public API:

- `messageConcurrency` strategies other than queueing (`latest`, `merge`, `drop`, debounce).
- Context blocks from `configureContext()`. Compute the system prompt in `system` or `beforeTurn`.
- Read-time truncation of older tool results and media eviction.
- Workspace tools, `getActions()` with its ledger, agent tools, skills, Think's own extensions (`getExtensions()`; Code Mode is above), MCP tools, messengers, channels policy, scheduled tasks, and workflows. Pass the tools these produce in `tools`.
- `listSubmissions` and `deleteSubmissions`. `pending()` lists open operations.
- Client tool ownership by participant, and the `cf_agent_chat_recovering` frame.
- `configure()` and `getConfig()`.

### Where ThinkHarness used directly differs from Think

Think sets these through options of the harness that are internal for now, so the two differ when you use `ThinkHarness` yourself:

| Behaviour                                      | Think                                                   | ThinkHarness used directly                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The model reports that the context is too long | Does nothing unless you set `contextOverflow`           | When `classifyError` returns `context-overflow` (`classifyContextOverflow` does), compacts the session and calls the model again, once. Without a classifier the turn ends with the error |
| Older messages in a long turn                  | Sent truncated, re-cut every `truncationStep` (8) steps | Sent whole                                                                                                                                                                                |
