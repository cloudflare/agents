---
title: Pi harness
pcx_content_type: get-started
description: Host pi-durable in a Durable Object with the PiHarness lifecycle capability. Connect a pi-ai model, add tools and skills, and keep Pi's work running across eviction.
---

`PiHarness` hosts [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) in a Durable Object. It opens Pi's own `Harness` over the object's SQLite database and wakes it from the object's alarm, so Pi's work goes on after eviction. Everything else is Pi's API.

Pi owns everything about a run: conversations, the transcript, the inbox of steers and follow-ups, generation, tool calls, retries, and crash recovery. `PiHarness` supplies the storage and the wake. It does not provide a chat protocol or user interface. Your application chooses how clients reach conversations, such as WebSockets, HTTP, or RPC.

## Install the Pi packages

```sh
npm install agents @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/pi-schema @earendil-works/chord
```

The four Pi packages are optional peer dependencies of `agents`, at `~1.7.0`. pi-durable is experimental, and its API can change in minor releases, so `agents` supports one Pi minor at a time. A new Pi minor can also store conversations in formats the previous one cannot read: after a conversation runs on Pi 1.6, rolling your Worker back to an `agents` version on Pi 1.5 blocks its tool calls and model requests, as Pi 1.6 stores them in versions Pi 1.5 does not run. Roll forward to fix a bad deploy instead. The examples use Workers AI through the `AI` binding. To configure the binding and choose other models, refer to [Models for pi-ai](../models-pi-ai.md).

## Create the harness

```ts
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { configure, createRegistry } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";

const BG = BACKGROUND_CONTEXT;

export class Assistant extends DurableObject<Env> {
  ai = createAI({ binding: this.env.AI });
  registry = createRegistry();

  harness = new PiHarness({
    // Everything Pi's Harness.open takes, apart from onWake.
    open: () => {
      const models = createModels();
      models.setProvider(this.ai.provider);
      const model = this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
      return {
        models,
        registry: this.registry,
        // Every new top-level conversation starts on this model.
        conversationCreated: (tx, conversation) =>
          conversation.owner === undefined && conversation.parent === undefined
            ? configure(tx, conversation.id, {
                model: { provider: model.provider, modelId: model.id },
                thinkingLevel: "low"
              })
            : undefined
      };
    }
  });

  lifecycle = Lifecycle.install(this).use(this.harness);

  async ask(prompt: string) {
    const pi = await this.harness.pi();
    const root = await pi.root(BG);
    const submission = await this.harness.admit(() =>
      root.submit({ type: "input", content: prompt }, BG)
    );
    return submission.wait(BG);
  }
}
```

`PiHarness` is a Lifecycle capability, so it runs on a plain Durable Object. `Lifecycle.install(this)` gives the object its startup, alarms and job queue, and `.use(this.harness)` installs the harness on it. The object needs a SQLite migration in your Wrangler configuration, like any Durable Object that uses SQLite storage. To use it from an `Agent`, which already has a lifecycle, call `this.lifecycle.use(this.harness)` in the constructor instead.

The harness has three methods:

| Method        | What it does                                                                                                                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi()`        | Pi's `Harness`, open. It waits for the object's startup, which opens Pi. After a storage error has closed Pi, it opens Pi again.                                                                               |
| `admit(work)` | Runs `work(pi)` after arming the wake. Use it for every call that can start work: `submit`, `abort`, `reset`, `signal`, and Pi's other calls that resume a run. See [How recovery works](#how-recovery-works). |
| `dispose()`   | Closes Pi's in-memory resources. Durable state is untouched, and the next `pi()` opens Pi again.                                                                                                               |

`open` returns Pi's `HarnessOptions` apart from `onWake`, which the harness supplies: models, the registry, `settings`, `env`, `conversationCreated`, `onReport` and the rest. It can be async. It runs once per open: at startup, and again after a storage error, so keep it safe to run more than once. If it throws, the call that opened Pi fails and the next call tries again. The harness opens Pi's storage itself, with its tables prefixed `pi_`.

`conversationCreated` runs in every commit that creates a conversation, so it is where defaults go. The one above configures top-level conversations only; subagents' conversations get theirs from the tool that creates them. A model is stored by its provider and id only. Pi resolves it at each request against the `Models` you opened Pi with, so it must be a model those `Models` list. Options passed to `ai(id, options)`, such as `fallback`, are not applied.

Create the registry per object, as the `registry` field above does, not at module scope: Pi keeps every `Harness` subscribed to its registry until the `Harness` closes, and an evicted object never closes it.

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

`skills(sources)` turns `agents/skills` sources (refer to [Agent Skills](../../think/index.md#agent-skills)) into a Pi extension named `agents.skills`. It has two tools, `activate_skill` and `read_skill_resource`, and a `skills` section that lists the skills. Sources can read skills from a Computer Workspace (`workspace()`), an R2 bucket (`r2()`), or code (`manifest()`). Install it in `open`, since it reads the sources:

```ts
import { skills } from "agents/harness/pi";
import * as agentSkills from "agents/skills";

open: async () => {
  this.registry.install(
    await skills([
      agentSkills.workspace(workspace), // /workspace/.agents/skills
      agentSkills.r2(this.env.SKILLS_BUCKET, { prefix: "skills/" })
    ])
  );
  return { models, registry: this.registry };
};
```

The sources are read once per open. The tools and their output match `@cloudflare/think`, so a skill behaves the same in both.

### Browser

`browserTool` from `agents/browser/pi` gives the model a persistent browser it drives with the Chrome DevTools Protocol. Put a `Browser` on the object's Lifecycle and install the tool in an extension:

```ts
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";

readonly browser = new Browser({ provider: browserRun(this.env.BROWSER) });

open: () => {
  this.registry.install({
    name: "browser",
    tools: [
      browserTool({ browser: this.browser, loader: this.env.LOADER })
    ]
  });
  return { models, registry: this.registry };
};

readonly lifecycle = Lifecycle.install(this).use(this.browser).use(this.harness);
```

It needs a `browser` binding, a `LOADER` Worker Loader binding, and `@cloudflare/codemode` installed (only until the deprecated codemode browser APIs are removed from `agents/browser`). Screenshots come back as images, and each conversation works in its own tab. Refer to [Persistent browser](../browse-the-web.md#persistent-browser) for how it behaves.

## Work with conversations

Use Pi's API through `harness.pi()`. A conversation has its own transcript, inbox, model and run, and conversations can run at the same time. `pi.root()` returns the root conversation, creating it on first use; `pi.createConversation()` and `conversation.fork()` make more, and `pi.conversation(id)` finds one again. Every call takes a Chord `Context`; `BACKGROUND_CONTEXT` is one with no deadline.

```ts
const pi = await this.harness.pi();
const conversation = await pi.createConversation(
  { ownership: { kind: "ownerless" } },
  BG
);

// Durable once it returns; the same requestId twice is one submission.
const submission = await this.harness.admit(() =>
  conversation.submit(
    {
      type: "input",
      content: "Summarize the latest report",
      requestId: "report-summary-42",
      whenBusy: "followUp"
    },
    BG
  )
);
const settled = await submission.wait(BG);
```

`submit` takes Pi's options: `whenBusy` (`followUp`, `steer` or `reject`), `whenIdle`, `onAbort`, `entry`, `notify` and `requestId`, and `type: "continue"` for a run without new input. `conversation.watch()` returns Pi's live view, `entries()` pages the transcript, and `context()` returns the active transcript. Refer to the [pi-durable README](https://github.com/earendil-works/pi/tree/main/packages/durable) for each.

Go through `harness.admit()` for `submit`, `abort`, `reset`, `pi.signal()` and any other call that can start work. Reads, `watch()` and `configure()` do not need it.

### Seed a conversation with an existing history

To start a conversation from a chat history your application already has, such as one imported from another system, write it into the transcript in the commit that creates the conversation. `pi.root()`, `pi.createConversation()` and `conversation.fork()` take Pi's `init` for that, and `agent` for its configuration. `init` runs after `conversationCreated`; if it throws, the conversation is not created.

Use Pi's own entry kinds, so Pi treats the messages as if they had happened in the conversation: `UserEntry` for a user message, `AssistantEntry` for a model message, and `ToolResultEntry` for a tool result, with an empty `diagnostics` list. An assistant message needs `usage`, which Pi sums; an imported message has none, so give it zeros. Its `api`, `provider` and `model` name the model that wrote it, as on a message Pi stores itself; the example takes them from a model of `createAI`.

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
const pi = await this.harness.pi();
const root = await pi.root(BG, {
  agent: { instructions: "You are an editor." },
  init: history(this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"))
});
```

`pi.root()` writes the history only when it creates the root. If anything used the root first, it already exists and `init` does not run, so call it before anything else uses the root.

### Label input the user did not type

Pi records every submitted input as a `pi.user` entry, as if the user typed it. To record that input came from your code, such as a scheduled job, a webhook or an approval, pass `entry` with a `kind` of your own and any `data` to keep with it:

```ts
await this.harness.admit(() =>
  conversation.submit(
    {
      type: "input",
      content: "The deploy was approved. Run the migration.",
      entry: { kind: "app.approval", data: { approved: true, by: "ben" } }
    },
    BG
  )
);
```

The model still gets the text as a user message. Only the transcript changes, so your UI can show it differently. Pi reserves kinds that start with `pi.`. The kind is a label, not a permission: the model reads the input as if the user wrote it.

### Tools that wait

A Pi tool can park instead of returning: it returns `{ kind: "sleep", signals, until }`, and Pi runs it again when one of the signals arrives or the deadline passes. While it waits, the call holds no invocation, so the object can hibernate or be evicted. Deliver a signal with `pi.signal()` through `harness.admit()`, for example from the request that carries a person's answer:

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
await this.harness.admit((pi) =>
  pi.signal(taskId, Answer, "answer", { text: "Yes" }, BG)
);
```

`admit` arms the wake before Pi takes the value, so if the object dies while the woken call runs, the wake's alarm restarts it.

A tool can also give a `cancel()`, which Pi runs when a parked call is aborted. A `beforeTool` hook can park a call before it runs, by returning `{ sleep: { signals, until } }`, to hold it for an approval, a rate limit or a budget. Pi runs that hook again each time it reopens, so the hook must be idempotent.

While a call is parked, its run is still going: the conversation's submission stays placed, and Pi's `pi.live` shows the call's slot as `sleeping` or `waiting`. Refer to [Tools that park](https://github.com/earendil-works/pi/tree/main/packages/durable#tools-that-park) in the pi-durable README for the rules a parking tool follows.

#### Wait for a subagent

To have a tool wait for another conversation's answer, create the conversation owned by the call, submit to it with `notify`, and park on Pi's `SubmissionSettled` signal under the same key. This is Pi's own subagent pattern:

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

When the child's input settles, Pi delivers the settled record to the call in the same commit, and the tool runs again with it. Because the child is owned by the call, aborting the parent session stops the child too, and a rerun before the park was stored finds the same child instead of creating another. The `requestId` makes a rerun find the same submission. If the task to notify has ended or does not exist, the input still settles as usual. `conversation.submit()` takes the same `notify` option, for a child your own code created, as a continue does.

### Inputs queued behind a failed run

A run fails with `model_error` when the model errors and Pi does not retry or the error outlasts its retries, with `no_model` when the conversation has no usable model, and with `turn_limit` when it reaches the conversation's `maxTurns` (after that round's tools ran). Its own submission settles `unanswered` with that reason; to answer it once the cause is fixed, submit `{ type: "continue" }`. Pi's `settings.afterFailedRun` decides what happens to the inputs queued behind it. Refer to [Failures and Recovery](https://github.com/earendil-works/pi/tree/main/packages/durable#failures-and-recovery) in the pi-durable README for what each value does. Set it in `open`:

```ts
open: () => ({
  models,
  registry: this.registry,
  settings: { afterFailedRun: "withdraw" }
});
```

| Value            | What callers see                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keep` (default) | The inputs stay queued, the conversation is idle, and their `wait()` keeps waiting. The next submission runs them first, in order. So does the next `reset()`, in the new context. |
| `continue`       | Their `wait()` returns their results as usual. If the cause persists, such as a missing model, each queued input fails in its own run.                                             |
| `withdraw`       | Their `wait()` returns `{ status: "unanswered", reason: "run_failed" }`.                                                                                                           |

With `keep`, the kept inputs are not work to Pi: its `wake()` counts tasks, not queued inputs. The wake job completes, and the object can hibernate until the next submission or `reset()`. Pass a `Context` with a deadline or abort signal to `wait()` if a caller should not wait that long. To withdraw a kept input, abort that submission, which settles it `unanswered` with reason `aborted`. Aborting the conversation stops it whole, which withdraws every kept input too, apart from those submitted with `onAbort: "keep"`.

## How recovery works

The harness keeps one Lifecycle job, `pi-wake`, at the time Pi's `wake()` asks for. While Pi has work running, the job is a heartbeat a minute out. While Pi's tasks sleep, such as a retry backoff, it is due when the first one wakes. When Pi has nothing to do, there is no job and no alarm. That includes a tool parked on a signal with no deadline: the object sleeps until your code delivers the signal. Pi tells the harness of each change through `onWake`, and sets no in-memory timer of its own, so the object can hibernate while a task sleeps.

When the job fires, the harness calls Pi's `resume()` and returns. It does not hold the alarm open while Pi works. Model streams keep the object alive while they run; a tool that waits without I/O does not, so the object can be evicted then. If the object is evicted or crashes with work running, the heartbeat restarts it, and Pi resumes from what it stored: a replay-safe tool call runs again, and an unsafe one is reported to the model as interrupted. A model request cut off mid-answer counts as a failed attempt under `settings.retry`, and the next attempt waits out the backoff. With no retry left, the operation ends unanswered with reason `interrupted`.

Pi reports new work through `onWake` after the commit that made it. An object that died in between would leave that work until something else woke the object. `harness.admit()` closes the gap by arming the heartbeat before it runs your call. A heartbeat that finds nothing to do costs one dispatch.

Pi shows a streaming answer and running tool output at once, but stores them in batches: with the next change that depends on them, such as the end of the answer, and at the latest after `settings.progress.persistWithinMs` (default 1,000 ms). A crash mid-stream loses up to that much of the stream, and a generation cut off before its first store leaves no partial answer in the transcript. To store every update instead, at the cost of a storage write each, set `settings: { progress: { persistWithinMs: 0 } }` in `open`.

A task that keeps crashing the object would restart it forever, so Pi ends a task cut off by a crash or eviction `settings.restartLimit` times in a row (default 5). A tool call ends with an error result the model sees, and the run goes on. A model request ends its run, and the run's submissions end unanswered with reason `restart_limit`. If you pass `onReport`, Pi reports it there as `task_interrupted`.

A storage error closes Pi for good: the call that hit it rejects with the error, calls underway reject with Pi's `SessionFailed`, and open watches end with `{ kind: "failed" }`. Pi reports it to `onReport` as `storage_failed`. The next `harness.pi()`, from a call or the heartbeat, opens Pi again, once the failed one has closed, and Pi recovers from what it committed. Closing waits for running task code, such as a tool call, to return, so code that ignores its abort signal delays the reopen.

If a wake fails, such as when `open` throws, the job tries again a heartbeat later.

## Run the example

The [Pi harness example](https://github.com/cloudflare/agents/tree/main/examples/next/harnesses/pi) sends `conversation.watch()` over WebSockets and projects Pi's view into a browser transcript. Its tools come from a `Workspace` from `@cloudflare/computer`: files, `exec` for JavaScript in a Dynamic Worker, and git. It uses a Workers AI model. [earendil's own sample](https://github.com/earendil-works/pi-durable-cloudflare) runs Pi on a Durable Object without the SDK.
