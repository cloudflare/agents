---
title: Pi harness
pcx_content_type: get-started
description: Host pi-durable sessions in a Durable Object with the PiHarness lifecycle capability. Connect a pi-ai model, add tools and skills, and keep sessions running across eviction.
---

`PiHarness` hosts [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) in a Durable Object. It opens Pi over the object's SQLite database and connects Pi's sessions to the Agents SDK lifecycle, which wakes sessions with work after eviction.

Pi owns everything about a run: the transcript, the inbox of steers and follow-ups, generation, tool calls, retries, and crash recovery. `PiHarness` supplies the storage and the wake. It does not provide a chat protocol or user interface. Your application chooses how clients reach sessions, such as WebSockets, HTTP, or RPC.

## Install the Pi packages

```sh
npm install agents @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/pi-schema @earendil-works/chord
```

The four Pi packages are optional peer dependencies of `agents`, at `~1.11.0`: install Pi 1.11, all four at the same version. pi-durable is experimental, and its API can change in minor releases, so `agents` lists each Pi minor it is tested with, at most two at a time. The examples use Workers AI through the `AI` binding. To configure the binding and choose other models, refer to [Models for pi-ai](../models-pi-ai.md).

A new Pi minor can also store conversations in formats the previous one cannot read, so moving from it back to an older Pi can be unsafe, whether you downgrade Pi itself or roll back `agents`:

- **From Pi 1.11 to 1.10** works, with one exception: a Pi code mode script with a `timeout_ms` that is waiting on a parked tool call stays blocked.
- **Back to Pi 1.9:** Pi 1.10 runs tool calls at a newer version, so a tool call that is running or parked, such as one waiting for a signal or approval, stays blocked.
- **Back to Pi 1.8:** Pi 1.9 saves each conversation's live status (the `pi.live` document) at a newer version, which Pi 1.8 refuses to read, so the conversation cannot be opened, even an idle one.
- **Back to Pi 1.7 or earlier:** Pi 1.8 migrates the session store when it opens, and an earlier Pi refuses to open a migrated store.
- **Back to Pi 1.5:** after a conversation runs on Pi 1.6, rolling your Worker back to Pi 1.5 blocks its tool calls and model requests, as Pi 1.6 stores them in versions Pi 1.5 does not run.

On Pi 1.10 and 1.9, a blocked call stops its whole session: new messages queue and get no answer until you call `session.abort()`. That also withdraws the queued messages, and on those versions it does not return them.

Where going back is unsafe, roll forward to fix a bad deploy instead.

## Create the harness

`PiHarness` uses a factory function to construct Pi's `Harness` so it can be instantiated lazily:

```ts
import { DurableObject } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";

export class Assistant extends DurableObject<Env> {
  ai = createAI({ binding: this.env.AI });
  registry = createRegistry();

  harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(this.ai.provider);
      return Harness.open(
        storage,
        instrument({ models, registry: this.registry }),
        context
      );
    },
    defaults: {
      model: this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      thinkingLevel: "low"
    }
  });

  lifecycle = Lifecycle.install(this).use(this.harness);

  async ask(prompt: string) {
    return (await this.harness.prompt(prompt)).text;
  }
}
```

`PiHarness` is a Lifecycle capability, so it runs on a plain Durable Object. `Lifecycle.install(this)` gives the object its startup, alarms and job queue, and `.use(this.harness)` installs the harness on it. The object needs a SQLite migration in your Wrangler configuration, like any Durable Object that uses SQLite storage. To use it from an `Agent`, which already has a lifecycle, call `this.lifecycle.use(this.harness)` in the constructor instead.

| Option     | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness`  | Required. Receives `{ storage, context, instrument, onWake }` and returns Pi's `Harness`, usually from `Harness.open`. Pass the options through `instrument`, which adds what the harness needs: `onWake`, so the object can hibernate while Pi's tasks sleep (see [How recovery works](#how-recovery-works)), and with `tracing`, tracing's telemetry and extension. Passing `onWake` to `Harness.open` yourself also works, without tracing. Models, the registry, `settings`, `env` and `onReport` are all yours to build here. |
| `defaults` | What a new session starts with: `model`, a pi-ai `Model` such as `ai("@cf/…")`, `thinkingLevel`, and `maxTurns`, the most tool rounds one run takes before it ends unanswered (`turn_limit`). Without a model, a session's prompts end unanswered (`no_model`) until one is set.                                                                                                                                                                                                                                                   |
| `tracing`  | Experimental. Traces Pi's runs as OpenTelemetry spans. Refer to [Trace runs](#trace-runs).                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Create the registry per object, as the `registry` field above does, not at module scope: Pi keeps every `Harness` subscribed to its registry until the `Harness` closes, and an evicted object never closes it.

The factory runs once per open: at startup, and again after a storage error (see [How recovery works](#how-recovery-works)), so keep it safe to run more than once. If it throws the operation that triggered it fails and the next operation tries again.

A model in `defaults` or `session.setModel()` is stored by its provider and id only. Pi resolves it at each request against the `Models` the factory opened Pi with, so it must be a model those `Models` list. Options passed to `ai(id, options)` there, such as `fallback`, are not applied.

## Add tools and prompt sections

Tools and system prompt sections are Pi extensions. An extension is a plain object with a `name`, `tools` and `sections`:

```ts
import {
  createRegistry,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const WordCount = obj({ text: str() });

const wordCount: ToolRegistration<typeof WordCount> = {
  name: "word_count",
  description: "Count the words in a text.",
  parameters: WordCount,
  // Pi may run it again after an eviction interrupted it.
  replay: "safe",
  // `text` is typed from `parameters` and is validated by Pi.
  async execute({ text }) {
    const words = text.split(/\s+/).filter(Boolean).length;
    return { output: [{ type: "text", text: String(words) }] };
  }
};

// One per object, as a field: `registry = createWritingRegistry();`
function createWritingRegistry() {
  const registry = createRegistry();
  registry.install({
    name: "writing",
    sections: [
      { key: "preamble", render: () => "You are an editor.", tag: false }
    ],
    tools: [wordCount]
  });
  return registry;
}
```

- **Tool arguments are typed from the schema.** Type a tool as `ToolRegistration<typeof Parameters>`; a bare `ToolRegistration` types its arguments as `unknown`.
- **Replay safety.** `replay: "safe"` lets Pi run a call again after an eviction cut it off. Otherwise the model gets an interrupted result instead of a second run. The default is `"unsafe"`.
- **What a running call can use.** `execute(args, api, context)` gets Pi's operations for the call: `api.output()` for running output, `api.details()` for a UI, and `api.memo()` for values that survive an eviction. `context.abortSignal` is aborted when the call is.
- **Sections.** A section's `render` runs before each request, with the conversation, its agent and offered tools, and committed reads. It is wrapped in `<key>` tags unless `tag` is `false`.

Pi's extensions can do more: hooks on model requests and tool calls (`hook(ToolTask, { beforeTool })`), durable tasks, wrapping another extension's tools, and choosing extensions per conversation. Refer to the [pi-durable README](https://github.com/earendil-works/pi/tree/main/packages/durable) for each. They all work on the registry `PiHarness` opens Pi with.

### Skills

`skills(sources)` turns `agents/skills` sources (refer to [Agent Skills](../../think/index.md#agent-skills)) into a Pi extension named `agents.skills`. It has two tools, `activate_skill` and `read_skill_resource`, and a `skills` section that lists the skills. Sources can read skills from a Computer Workspace (`workspace()`), an R2 bucket (`r2()`), or code (`manifest()`). Install it in the factory, since it reads the sources:

```ts
import { skills } from "agents/harness/pi";
import * as agentSkills from "agents/skills";

harness: async ({ storage, context, instrument }) => {
  this.registry.install(
    await skills([
      agentSkills.workspace(workspace), // /workspace/.agents/skills
      agentSkills.r2(this.env.SKILLS_BUCKET, { prefix: "skills/" })
    ])
  );
  return Harness.open(
    storage,
    instrument({ models, registry: this.registry }),
    context
  );
};
```

The sources are read once, when the factory builds the extension. The tools and their output match `@cloudflare/think`, so a skill behaves the same in both. In Pi's code mode, a script's result lists each call to them by its `{ name }` or `{ name?, path }`.

### Browser

`browserTool` from `agents/browser/pi` gives the model a persistent browser it drives with the Chrome DevTools Protocol. Put a `Browser` on the object's Lifecycle and install the tool in an extension:

```ts
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";

readonly browser = new Browser({ provider: browserRun(this.env.BROWSER) });

harness: async ({ storage, context, instrument }) => {
  this.registry.install({
    name: "browser",
    tools: [
      browserTool({ browser: this.browser, loader: this.env.LOADER })
    ]
  });
  return Harness.open(
    storage,
    instrument({ models, registry: this.registry }),
    context
  );
};

readonly lifecycle = Lifecycle.install(this).use(this.browser).use(this.harness);
```

It needs a `browser` binding, a `LOADER` Worker Loader binding, and `@cloudflare/codemode` installed (only until the deprecated codemode browser APIs are removed from `agents/browser`). Screenshots come back as images, and each conversation works in its own tab. Refer to [Persistent browser](../browse-the-web.md#persistent-browser) for how it behaves.

## Work with sessions

A session is a Pi conversation. Each has its own transcript, inbox, model and run, and they can run at the same time.

```ts
// The root session.
const { text } = await this.harness.prompt("What is 47 × 19?");

// Another session, on a cheaper model.
const session = await this.harness.sessions.create();
await session.setModel(this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"));

// Durable once it returns; the same operation id twice is one submission.
// Pi refuses an empty id, or one with a lone surrogate or NUL.
const receipt = await session.submit("Summarize the latest report", {
  operationId: "report-summary-42"
});
const result = await session.wait(receipt.operationId);
```

| Call                                                                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt(input)`                                                              | Submits and waits: the answer, and the transcript after it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `submit(input, { operationId, whenBusy, whenIdle, onAbort, entry, notify })` | Hands the input to Pi and returns as soon as Pi has saved it, without waiting for the model. If the session is already working, the input waits until that work finishes. With `whenBusy: "steer"`, it joins the running work instead, after the current round of tool calls. With `whenBusy: "reject"`, it is not admitted: `submit` rejects with Pi's `ConversationBusy` and nothing is saved, so the same `operationId` can be submitted again later. With `whenIdle: "reject"`, an idle session refuses the input the same way, with Pi's `ConversationIdle`, so it never starts a run of its own; with `whenBusy: "steer"`, the input joins the running work or is refused, without racing the run's end. With `onAbort: "keep"`, aborting the session leaves the input queued instead of withdrawing it, and the next input, `continue()` or `reset()` runs it first (a kept steer waits for the next input or `continue()`); use it for input its sender cannot send again, such as another agent's message. `entry` records where the input came from (see below). `notify` names a Pi task to signal when the input settles (see [Wait for a subagent](#wait-for-a-subagent)). |
| `wait(operationId, signal?)`                                                 | The operation's result once Pi settles it. Aborting `signal` stops only the wait, not the work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `steer(input)`                                                               | `submit` with `whenBusy: "steer"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `continue({ operationId, notify })`                                          | Starts a run on the transcript as it is, without a new message, for example after a run ended unanswered. Only an idle session takes one: a busy one rejects with Pi's `ConversationBusy`. Inputs kept behind a failed run or an abort join it. A transcript that ends in an answer has nothing to continue: the operation settles `unanswered` with reason `nothing_to_answer`. `notify` works as it does on `submit`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `abort(operationId?)`                                                        | Withdraws a queued operation and resolves `false` if it had already settled. If the operation had already joined the running work, that run is aborted as with no id, and it resolves `true` without listing what that withdrew. With no id, stops everything running in the session, withdraws its queued inputs apart from those submitted with `onAbort: "keep"`, and resolves once the session is idle with `{ withdrawn }`: each withdrawn input's `session`, `operationId`, `input`, `whenBusy` and `entry`, so you can hand them back to their senders. Pi decides them in the same commit that stops the run, so none submitted meanwhile is missed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pending()`                                                                  | Operations Pi has not settled yet: queued, or part of the running work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `messages()`                                                                 | Pi's transcript entries since the newest reset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `watch(window?)`                                                             | Pi's view of the session: the newest transcript entries, and the session's live state, such as the answer being streamed, running tools, and why the last run ended without an answer. Each change carries Pi's operations, for a client that forwards them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `entries(query, limit)`                                                      | A page of the session's transcript, including entries before its resets. Pages a transcript longer than the view's window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `reset(handoff?)`                                                            | Starts a new context, optionally from a handoff note. Inputs kept behind a failed run or an abort start a run in it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `setModel(model)`                                                            | Changes this session's model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `busy()`                                                                     | Whether a run is going.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`harness.prompt()`, `submit()`, `wait()`, `abort()`, `messages()` and `pending()` act on the root session, or on `{ session }`. `harness.sessions` has `create()`, `fork(from)`, `get(id)` and `list()`, which includes sessions subagents created. `ROOT_SESSION` is the root's id. `harness.signal()` delivers a signal to a parked tool call (see [Tools that wait](#tools-that-wait)).

The root session is created on its first use, with `defaults`: the first call that works with it, such as `prompt()`, `submit()`, `messages()` or `watch()`, creates it. Until then `sessions.list()` does not include it, and Pi's own `pi.conversation(ROOT_CONVERSATION_ID)` through `harness.pi()` returns `undefined`. Pi's own `pi.root()` would create it without `defaults`, so use `harness.root()` instead. Calls that only read around it, such as `pending()`, `busy()` and `list()`, do not create it. To create it yourself, with your own configuration or history, call `harness.root()` (see [Seed a session with an existing history](#seed-a-session-with-an-existing-history)).

`messages()` and `watch()` are Pi's own records, not a UI-ready chat transcript. The example below projects them into one.

```ts
const watch = await session.watch();
render(watch.value);
watch.start(async (call) => {
  if (call.kind === "value") render(call.value);
});

function render(view: ConversationView): void {
  const live = view.docs["pi.live"] as LiveState;
  drawEntries(view.entries);
  if (live.generation?.message) drawStreaming(live.generation.message);
  if (live.runFailure) drawFailure(live.runFailure);
}
```

The window holds the newest 50 entries and grows to 100 before its oldest leave. To render a longer transcript, merge each value into Pi's `ConversationTranscript`, which pages older entries with `session.entries()`.

### Seed a session with an existing history

To start a session from a chat history your application already has, such as one imported from another system, write it into the session's transcript in the commit that creates the session. `harness.root()`, `sessions.create()` and `sessions.fork()` take Pi's `init` for that, and `agent` for the session's configuration:

| Option  | What it is                                                                                                                                                                                                                                                                                                                   |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent` | Pi's `AgentChange`, such as `instructions` or `thinkingLevel`. For the root and `create()`, it is applied over `defaults`. A fork starts with the configuration of the session it forks, and `agent` is applied over that. As in Pi, a field that is `undefined` leaves the value underneath in place, and `null` clears it. |
| `init`  | Pi's `ConversationInit`, `(tx, conversationId) => …`. It runs inside the commit that creates the session, after `agent`. Append one entry per message with `tx.appendEntry()`. If it throws, the commit fails and the session is not created.                                                                                |

Use Pi's own entry kinds, so Pi treats the messages as if they had happened in the session: `UserEntry` for a user message, `AssistantEntry` for a model message, and `ToolResultEntry` for a tool result, with an empty `diagnostics` list. An assistant message needs `usage`, which Pi sums; an imported message has none, so give it zeros. Its `api`, `provider` and `model` name the model that wrote it, as on a message Pi stores itself; the example takes them from a model of `createAI`.

```ts
import type {
  Api,
  AssistantMessage,
  Model,
  Usage
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type ConversationInit
} from "@earendil-works/pi-durable";

const NO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

/** The history, one entry per message, as `model` wrote it. */
function history(model: Model<Api>): ConversationInit {
  const answer = (
    content: AssistantMessage["content"],
    stopReason: AssistantMessage["stopReason"]
  ): AssistantMessage => ({
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: NO_USAGE,
    stopReason,
    timestamp: Date.now()
  });
  return async (tx, conversationId) => {
    const timestamp = Date.now();
    await tx.appendEntry(UserEntry, conversationId, {
      model: [
        { role: "user", content: "How many words is the draft?", timestamp }
      ]
    });
    await tx.appendEntry(AssistantEntry, conversationId, {
      model: [
        answer(
          [
            {
              type: "toolCall",
              id: "call-1",
              name: "word_count",
              arguments: { text: "The quick brown fox" }
            }
          ],
          "toolUse"
        )
      ]
    });
    await tx.appendEntry(ToolResultEntry, conversationId, {
      model: [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "word_count",
          content: [{ type: "text", text: "4" }],
          isError: false,
          timestamp
        }
      ],
      data: { diagnostics: [] }
    });
    await tx.appendEntry(AssistantEntry, conversationId, {
      model: [
        answer([{ type: "text", text: "The draft is 4 words long." }], "stop")
      ]
    });
  };
}

// In the Durable Object:
const { session, created } = await this.harness.root({
  agent: { instructions: "You are an editor." },
  init: history(this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"))
});
if (!created) {
  // The root already existed, so the history was not written.
}
await session.prompt("Make it longer.");
```

`harness.root()` returns the root session and `created`. When the root does not exist yet, it creates it with `agent` and `init` in one commit, and `created` is `true`. When it already exists, because a call used it first or an earlier `root()` created it, nothing is written, `init` does not run, and `created` is `false`. So call `root()` before anything else uses the root, and check `created` rather than assuming the history was written. A `root()` whose `init` throws creates nothing, so a later `root()` can try again.

`sessions.create({ agent, init })` and `sessions.fork(from, { agent, init })` seed the session they create the same way. A fork's `init` appends after the history it copies from `from`.

### Label input the user did not type

Pi records every submitted input as a `pi.user` entry, as if the user typed it. Your code often submits input of its own, such as a prompt from a scheduled job, a webhook payload or the outcome of an approval. To record where that input came from, pass `entry` with a `kind` of your own and any `data` you want to keep with it:

```ts
await session.submit("The deploy was approved. Run the migration.", {
  entry: { kind: "app.approval", data: { approved: true, by: "ben" } }
});
```

The model sees no difference: it still gets the text as a user message. Only the transcript changes. The input is stored with your `kind` and `data` instead of `pi.user`, and `messages()`, `watch()` and `entries()` return both, so your UI can show it differently, for example as "Approved by ben" rather than as something the user said. Pi reserves kinds that start with `pi.`, so use a prefix of your own, such as `app.`.

The kind is a label, not a permission. It records what your code said the input was, and nothing checks it. The model reads the input as if the user wrote it, so do not put anything in it that you would not let the user send.

The example app folds the transcript into chat messages, ignores `kind` and `data`, and shows every input as a user message. To show labelled input differently, read them from the entry.

### Tools that wait

A Pi tool can park instead of returning: it returns `{ kind: "sleep", signals, until }`, and Pi runs it again when one of the signals arrives or the deadline passes. While it waits, the call holds no invocation, so the object can hibernate or be evicted. Deliver a signal with `harness.signal()`, for example from the request that carries a person's answer:

```ts
import { defineSignal } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const Answer = defineSignal({
  name: "app.answer",
  version: 1,
  schema: obj({ text: str() })
});

// In the tool's execute(args, api, context): park until the answer comes.
const answer = await api.readSignal(Answer, "answer", context);
if (answer?.kind === "value") {
  return { output: [{ type: "text", text: answer.value.text }] };
}
await showQuestion(api.taskId, args.question);
return { kind: "sleep", signals: [Answer.key("answer")] };

// Later, in your agent, with the task id the question was shown with:
await this.harness.signal(taskId, Answer, "answer", { text: "Yes" });
```

`harness.signal()` returns Pi's result: `delivered`, or `duplicate`, `invalid`, `closed` or `not_found` when the call did not take the value. It schedules the harness's wake before it hands Pi the value, so if the object dies while the woken call runs, the wake's alarm restarts it. Deliver signals through it rather than through `harness.pi()`.

A tool can also give a `cancel()`, which Pi runs when a parked call is aborted, for example to cancel the work it was waiting on. A `beforeTool` hook can park a call before it runs, by returning `{ sleep: { signals, until } }`, to hold it for an approval, a rate limit or a budget. Pi runs that hook again each time it reopens, so the hook must be idempotent.

While a call is parked, its run is still going: `pending()` lists its operation as `running`, `busy()` is `true`, and Pi's `pi.live` shows the call's slot as `sleeping` or `waiting`. Refer to [Tools that park](https://github.com/earendil-works/pi/tree/main/packages/durable#tools-that-park) in the pi-durable README for the rules a parking tool follows.

#### Wait for a subagent

To have a tool wait for another session's answer, create the session owned by the call, submit to it with `notify`, and park on Pi's `SubmissionSettled` signal under the same key. This is Pi's own subagent pattern:

```ts
import { SubmissionSettled } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";

// Inside a tool's execute({ task }, api, context):
const state = await api.readSignal(SubmissionSettled, "answered", context);
if (state?.kind === "value") {
  const settled = state.value;
  if (settled.status !== "done" || settled.type === "write") {
    return {
      output: [{ type: "text", text: `Subagent ended: ${settled.status}` }],
      isError: true
    };
  }
  const answer = await api.commit((tx) => tx.entry(settled.answer), context);
  const message = answer?.model?.[0] as AssistantMessage;
  return { output: message.content.filter((part) => part.type === "text") };
}
// The call's own child: found again on a rerun, stopped with the call.
const child = await api.commit(async (tx) => {
  const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1))
    .items[0];
  if (existing !== undefined) return existing.id;
  const created = await tx.createConversation({
    ownership: { kind: "task", taskId: api.taskId }
  });
  return created.id;
}, context);
await (
  await api.conversation(child, context)
)?.submit(
  {
    type: "input",
    content: task,
    requestId: `subagent:${api.taskId}`,
    notify: { taskId: api.taskId, key: "answered" }
  },
  context
);
return { kind: "sleep", signals: [SubmissionSettled.key("answered")] };
```

When the child's input settles, Pi delivers the settled record to the call in the same commit, and the tool runs again with it. Because the child is owned by the call, aborting the parent session stops the child too, and a rerun before the park was stored finds the same child instead of creating another. The `requestId` makes a rerun find the same submission. If the task to notify has ended or does not exist, the input still settles as usual. `session.submit()` and `session.continue()` take the same `notify` option, for a child your own code created.

### Inputs queued behind a failed run

A run fails with `model_error` when the model errors and Pi does not retry or the error outlasts its retries, with `no_model` when the session has no usable model, and with `turn_limit` when it reaches `defaults.maxTurns` (after that round's tools ran). Its own operation settles `unanswered` with that reason; to answer it once the cause is fixed, call `session.continue()`. Pi's `settings.afterFailedRun` decides what happens to the inputs queued behind it. Refer to [Failures and Recovery](https://github.com/earendil-works/pi/tree/main/packages/durable#failures-and-recovery) in the pi-durable README for what each value does. Set it in the factory:

```ts
harness: ({ storage, context, instrument }) =>
  Harness.open(
    storage,
    instrument({
      models,
      registry: this.registry,
      settings: { afterFailedRun: "withdraw" }
    }),
    context
  );
```

| Value            | What callers see                                                                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keep` (default) | `pending()` lists the inputs as `queued`, `busy()` is `false`, and `wait()` keeps waiting. The next `submit()` runs them first, in order, then the new input. The next `reset()` runs them in the new context. |
| `continue`       | `wait()` returns their results as usual. If the cause persists, such as a missing model, each queued input fails in its own run.                                                                               |
| `withdraw`       | `wait()` returns `{ status: "unanswered", reason: "run_failed" }`, and `pending()` no longer lists them.                                                                                                       |

With `keep`, the kept inputs are not work to Pi: its `wake()` counts tasks, not queued inputs. The wake job completes, and the object can hibernate until the next `submit()` or `reset()`. Pass a `signal` to `wait()` if a caller should not wait that long. To withdraw a kept input, call `abort(operationId)`, which settles it `unanswered` with reason `aborted`. `session.abort()` with no id stops the whole session, which withdraws every kept input too, apart from those submitted with `onAbort: "keep"`.

## Trace runs

For the Worker binding and dashboard setup, see [Trace your first agent turn](../getting-started-with-tracing.md).

Set `tracing` to send Pi's runs to an OpenTelemetry backend as [GenAI spans](https://opentelemetry.io/docs/specs/semconv/gen-ai/), and pass the factory's options through `instrument`:

```ts
harness = new PiHarness({
  harness: ({ storage, context, instrument }) =>
    Harness.open(
      storage,
      instrument({ models, registry: this.registry }),
      context
    ),
  defaults: { model },
  tracing: { exporter: this.env.OTLP }
});
```

`exporter` is required: the `otlp` binding, or anything with its `ingest()`, such as `memoryExporter()` from `agents/observability/pi` in tests. If `tracing` is set but the factory does not use `instrument`, nothing is traced, and the harness logs a warning. Pi's tracing options are unchanged by the AI SDK tracing migration; refer to [Migrating AI SDK tracing to the OTLP binding](../migration-to-otlp-tracing-pi.md).

Each run is one `invoke_agent` span, with a `chat` span for each model request and an `execute_tool` span for each tool call. A subagent's run nests under the tool call that started it. A run that the object's eviction or a crash interrupts keeps its trace: the object that resumes it continues the same spans. Token usage and cost are on the `chat` spans. The harness sends spans in the background and flushes them as each step of its job ends, so you do not call `flush()`.

Agent spans are in their own trace, separate from the Worker's. With [Workers tracing](https://developers.cloudflare.com/workers/observability/traces/) on, each agent span also has an anchor span in the Worker's trace, with the same name and a span link to the agent span. What the runtime records while that work runs, such as the provider `fetch` under a `chat` anchor or a tool's binding calls under its `execute_tool` anchor, nests under the anchor. Anchors carry no `gen_ai.*` attributes and no content. A run can continue in another invocation after an eviction, so each step of a run has its own `invoke_agent` anchor in the trace of the invocation that ran it. On a runtime without span links, there are no anchors.

The agent's name in traces (`gen_ai.agent.name`) is the object's class name. Set the harness's `agentName` option to name it yourself, for example `agentName: "support"`. A subagent is named after the tool that started it. Name a kind of agent, never an ID or a title your customers choose, since observability backends group runs by the name.

The harness fills in these from the object, and `tracing` can override each:

| Option           | Default                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`        | The object's name, as `gen_ai.agent.id`.                                                                                                             |
| `conversationId` | Pi's session ID for each conversation, so each session of the object has its own. Refer to [Conversation IDs](../observability.md#conversation-ids). |

A subagent's run nests under the tool call that started it, or under the tool call that created the task that sent it its input, so a subagent that a background task messages after the call returned is still that call's subagent.

Pi records all content by default. To keep only metadata, set `tracing: { exporter: this.env.OTLP, content: false }`. To exclude individual categories, set `messages`, `systemInstructions`, `tools` (full definitions), `toolCalls` (arguments and results), or `errors` to `false`. Each accepts a boolean or a function evaluated when recording. Category settings override `content`. Tool names, usage, timings, and status remain available. If a span is too large, Pi reduces definitions to tool names and drops messages from the middle of the history. Refer to [Pi tracing](../observability.md#pi-tracing) for all options.

Spans get their timings, usage and status from Pi's telemetry, and their content from a Pi extension named `agents.tracing`, which `instrument` adds last, after your extensions, so it records requests as they were sent. It is added to `settings.extensions` too, when you set that list. A conversation that selects its own extensions (an `extensions` array in its agent state) must list `agents.tracing`, or its spans have no content. Do not give an extension of yours that name: tracing's replaces it.

To trace a Pi `Harness` you open without `PiHarness`, refer to [Pi tracing](../observability.md#pi-tracing).

## How recovery works

The harness schedules one lifecycle job, driven by Pi's `wake()`. While Pi has work running, the job waits on it and refreshes itself as a heartbeat. While Pi's tasks sleep, such as a retry backoff, the job is due when the first one wakes. Pi says when through the `onWake` that `instrument` adds to the factory's options, and sets no in-memory timer of its own, so the object can hibernate until then. A task that sleeps while other work runs, such as a compaction retry during a generation, is resumed from the job's wait when it is due. Without `onWake` (a factory that neither uses `instrument` nor passes `onWake`) the harness still works, but Pi's timer keeps the object in memory, and billed, while a task sleeps, and the harness logs a warning. When Pi has nothing to do, the job completes. That includes a tool parked on a signal with no deadline: nothing is due, so no alarm is set, and the object sleeps until your code delivers the signal with `harness.signal()`, which opens Pi again, schedules the wake and resumes the call. If the object is evicted or crashes, the job is still due, so its alarm restarts the object. Pi reopens its stored state and resumes the session's work: a replay-safe tool call runs again, and an unsafe one is reported to the model as interrupted. A model request cut off mid-answer is not sent again at once: it counts as a failed attempt under `settings.retry`, and the next attempt waits out the backoff. With no retry left, the operation ends unanswered with reason `interrupted`.

Pi shows a streaming answer and running tool output at once, but stores them in batches: with the next change that depends on them, such as the end of the answer, and at the latest after `settings.progress.persistWithinMs` (default 1,000 ms). A crash mid-stream loses up to that much of the stream, and a generation cut off before its first store leaves no partial answer in the transcript. To store every update instead, at the cost of a storage write each, set `settings: { progress: { persistWithinMs: 0 } }` in the factory's `Harness.open`.

A task that keeps crashing the object would restart it forever, so Pi ends a task cut off by a crash or eviction `settings.restartLimit` times in a row (default 5). A tool call ends with an error result the model sees, and the run goes on. A model request ends its run, and the run's operations end unanswered with reason `restart_limit`. Either way the job completes and the object can hibernate. If your factory passes `onReport` to `Harness.open`, Pi reports it there as `task_interrupted`. To run the work again, call `session.continue()`, which answers the transcript as it is, or submit it again.

A storage error closes Pi for good: the call that hit it rejects with the error, and calls underway reject with Pi's `SessionFailed` and `watch()` handles already open end with `{ kind: "failed" }`, so retry them. If your factory passes `onReport` to `Harness.open`, Pi reports the failure there as `storage_failed`. Once the failed Pi has closed, the harness opens Pi again, which runs the factory again, on the next call or the job's next step. Closing waits for running task code, such as a tool call, to return, so code that ignores its abort signal delays the reopen. Pi recovers from what it committed and resumes its work the same way.

If a step of the job fails, such as when the factory throws, the job is not dropped. It tries again after 30 seconds, doubling the delay with each failure in a row up to 10 minutes, and goes back to its usual schedule once a step succeeds. A Durable Object memory-limit reset that fails Pi while the job waits on it counts against the alarm's memory-limit circuit breaker. Lifecycle backs the job off and drops it after repeated resets. The next call opens Pi again and pushes the job again, so Pi's restart limit is what eventually ends a task that keeps causing resets.

Every operation waits for the object's startup, which runs the factory. A call over RPC that arrives first waits for it rather than opening Pi on its own.

## Run the example

The [Pi harness example](https://github.com/cloudflare/agents/tree/main/examples/next/harnesses/pi) sends `session.watch()` over WebSockets and projects Pi's view into a browser transcript. Its tools come from a `Workspace` from `@cloudflare/computer`: files, `exec` for JavaScript in a Dynamic Worker, and git. It uses a Workers AI model.
