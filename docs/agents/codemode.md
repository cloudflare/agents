# Codemode

Codemode lets a model write and run code that calls your functions, instead of calling tools one at a time. The model gets one tool that runs code. Inspired by [CodeAct](https://machinelearning.apple.com/research/codeact), it works because LLMs are better at writing code than making individual tool calls — they have seen millions of lines of real-world TypeScript but only contrived tool-calling examples.

This page uses `CodemodeBackend` from [`@cloudflare/computer`](https://github.com/cloudflare/computer/tree/main/packages/computer) ("Computer" below), a package that gives a Durable Object a `Workspace`: a durable filesystem with places to run code, called backends. New code should use it. The repository also has an older implementation, `@cloudflare/codemode`, which still provides some things Computer does not. See [What still needs `@cloudflare/codemode`](#what-still-needs-cloudflarecodemode).

## When to use codemode

Codemode is most useful when the LLM needs to:

- **Chain multiple tool calls** with logic between them (conditionals, loops, error handling)
- **Compose results** from different tools before returning
- **Work with MCP servers** that expose many fine-grained operations
- **Perform multi-step workflows** that would require many round-trips with standard tool calling

For simple, single tool calls, standard AI SDK tool calling is simpler and sufficient.

## Set up

Install Computer and the packages the example agent uses:

```sh
npm install @cloudflare/computer agents @cloudflare/ai-chat ai workers-ai-provider
npm install -D cf
```

The React client later on this page also needs React and a Vite setup. [`examples/workspace-chat`](https://github.com/cloudflare/agents/blob/main/examples/workspace-chat) is a complete project to copy from.

Codemode itself needs only a [Worker Loader](https://developers.cloudflare.com/dynamic-workers/) binding (`LOADER`), which starts the isolated Workers that run the model's code, and the `nodejs_compat` compatibility flag. In the example below, the `AI` binding is for the model and `assets` is for the chat client.

```ts
// cloudflare.config.ts
import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "orders-agent",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*"]
  },
  exports: {
    OrdersAgent: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      OrdersAgent: bindings.durableObject({
        worker,
        exportName: "OrdersAgent"
      }),
      AI: bindings.ai({ dev: { remote: true } }),
      LOADER: bindings.workerLoader()
    }
  }
});
```

## Give an agent a codemode tool

This agent helps a support team with customer orders. It is an [`AIChatAgent`](./chat-agents.md) whose model can look orders up and, with a person's approval, refund them.

`Orders` stands for your own application code: `get(id)` returns an order or throws, and `refund(id, { idempotencyKey })` marks it refunded.

The code on this page ran on `@cloudflare/computer` 0.10.0 and 0.11.6.

```ts
// src/server.ts
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { callable, routeAgentRequest } from "agents";
import { convertToModelMessages, isStepCount, streamText } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { Orders } from "./orders";

export class OrdersAgent extends AIChatAgent {
  orders = new Orders(this.ctx.storage.sql);

  workspace = new Workspace({
    storage: this.ctx.storage,
    backends: [
      new CodemodeBackend({
        loader: this.env.LOADER,
        // Lets a run wait in `ctx.interrupt()`.
        onInterrupt: "replay",
        // Tell connected clients to load the list of approvals again.
        onWait: () => this.broadcastApprovalsChanged(),
        modules: {
          "codemode:tools": {
            // Arguments arrive as an array of JSON values, written by the model.
            getOrder: ([id]) => this.orders.get(String(id)),

            refundOrder: async ([id], ctx) => {
              const order = this.orders.get(String(id));
              const { approved } = await ctx.interrupt<{ approved: boolean }>({
                action: "refundOrder",
                order
              });
              if (!approved) throw new Error("A person rejected the refund.");
              return this.orders.refund(order.id, {
                idempotencyKey: ctx.callId
              });
            }
          }
        }
      })
    ]
  });

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        sessionAffinity: this.sessionAffinity
      }),
      instructions: "You help a support team with customer orders.",
      messages: await convertToModelMessages(this.messages),
      tools: createAITools({
        workspace: this.workspace,
        exec: {
          backends: {
            codemode: {
              description: [
                "Use this to work with orders. `codemode:tools` exports:",
                "- `getOrder(id: string): Promise<{ id: string; item: string; total: number; status: string }>`",
                "- `refundOrder(id: string)`: refunds the order and returns it. A person approves each refund first. It throws if they reject it."
              ].join("\n")
            }
          }
        }
      }),
      stopWhen: isStepCount(10),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  @callable()
  async listApprovals() {
    return this.workspace.runtime.pending();
  }

  @callable()
  async answerApproval(id: string, callId: string, approved: boolean) {
    await this.workspace.runtime.respond(id, callId, { approved });
    this.broadcastApprovalsChanged();
  }

  broadcastApprovalsChanged() {
    this.broadcast(JSON.stringify({ type: "approvals-changed" }));
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
```

The parts that matter for codemode:

- **`Workspace`** is created on the agent and stores its data in the agent's Durable Object storage.
- **`CodemodeBackend`** is the backend that runs the model's JavaScript, in Workers started from `this.env.LOADER`.
- **`"codemode:tools"`** holds the functions the model's code can import. They run in your Durable Object, not in the sandbox. Each one receives its arguments as an array of JSON values. The model writes those values, so check them as you would any model input.
- **`createAITools`** turns the workspace into AI SDK tools. One of them, `exec`, runs code. It also gives the model file tools such as `read`, `write`, and `ls`.
- **`exec.backends.codemode.description`** tells the model how to call your functions. Without it, the model learns only the [export names](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#modules). Write down each function's arguments, return value, and errors. Your text is added before Computer's own description of the backend.

## How a run works

A run is one execution of the model's code. The model writes an ES module (JavaScript with `import` and `export`) and imports your functions from `codemode:tools`. For example, asked which of three orders were lost, it can import `getOrder`, loop over the IDs, and return the matching orders from a single tool call.

- Each run gets its own [isolated Worker](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#isolation-and-lifecycle).
- The run has [no network access](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#network-access) by default.
- The default timeout is 60 seconds. Time spent waiting for a person does not count.
- Only JavaScript runs.

## Ask a person first (experimental)

A function can stop a run until a person answers. Computer marks this experimental, including `onInterrupt: "replay"`, `ctx.interrupt()`, `pending()`, and `respond()`. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).

`refundOrder` in the server above does this:

```ts
refundOrder: async ([id], ctx) => {
  const order = this.orders.get(String(id));
  const { approved } = await ctx.interrupt<{ approved: boolean }>({
    action: "refundOrder",
    order
  });
  if (!approved) throw new Error("A person rejected the refund.");
  return this.orders.refund(order.id, {
    idempotencyKey: ctx.callId
  });
};
```

When the model's code calls `refundOrder()`, the function reads the order and stops at `ctx.interrupt()`. Nothing is refunded yet. The object you pass to `ctx.interrupt()` is what you show the person. The `exec` tool call stays open until they answer, so the chat turn stays open too.

The answer is what `ctx.interrupt()` returns:

- **Approved:** the generated code gets the refunded order as the return value of `refundOrder()`.
- **Rejected:** `refundOrder()` throws in the generated code with "A person rejected the refund." If the code does not catch the error, the run fails with exit code 1 and the message in `stderr`.

### The code runs again from the top

The run does not continue from the line where it stopped. When the answer arrives, the code [runs again from the start](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#how-replay-works). Calls that already finished are not made again: they are answered from a journal saved in SQLite. The call that was waiting is the exception. Its function runs again from its first line, and this time `ctx.interrupt()` returns the answer.

So anything before `ctx.interrupt()` must be safe to repeat. Here `orders.get()` runs twice and `orders.refund()` runs once.

The refund passes `ctx.callId` as an idempotency key, a value your code can use to recognize a repeat of the same operation. `ctx.callId` stays the same when a call runs again, so `orders.refund()` can use it to refund only once, even if it is called again after an interruption.

### List and answer requests

The agent exposes two [callable methods](./callable-methods.md), one to list waiting requests and one to answer them. `onWait` calls `broadcastApprovalsChanged()` so connected clients know to load the list again.

```ts
  @callable()
  async listApprovals() {
    return this.workspace.runtime.pending();
  }

  @callable()
  async answerApproval(id: string, callId: string, approved: boolean) {
    await this.workspace.runtime.respond(id, callId, { approved });
    this.broadcastApprovalsChanged();
  }

  broadcastApprovalsChanged() {
    this.broadcast(JSON.stringify({ type: "approvals-changed" }));
  }
```

These two methods do not check who is calling. Any client that can connect to the agent can read the waiting requests and approve a refund. Before you use this pattern, authenticate connections and check that the caller is allowed to approve. See [Routing with Authentication](./routing.md#routing-with-authentication).

One entry from `listApprovals()`:

```json
{
  "id": "f365fbd9-3598-44e7-8900-8d7f863b67a9",
  "callId": "f365fbd9-3598-44e7-8900-8d7f863b67a9:2",
  "payload": {
    "action": "refundOrder",
    "order": { "id": "A2", "item": "Lamp", "total": 25, "status": "lost" }
  },
  "since": 1798559497859,
  "metadata": {},
  "backend": "codemode"
}
```

`id` identifies the run and `callId` the waiting call. Pass both to `respond()`. `payload` is what you gave `ctx.interrupt()`. Computer 0.11.5 and later add a `paused` field. Answering a request that was already answered throws an error with code `ENOTWAITING`.

### Show requests in the client

There is no built-in chat UI for these requests, so you build it. In this React client, `useAgent` comes from `agents/react`, `useAgentChat` from `@cloudflare/ai-chat/react`, and the `WorkspaceRuntimePendingCall` type from `@cloudflare/computer`.

Load the list when the server says it changed, when the page opens, and when the chat status changes:

```tsx
const [approvals, setApprovals] = useState<WorkspaceRuntimePendingCall[]>([]);

const agent = useAgent<OrdersAgent>({
  agent: "OrdersAgent",
  name: new URLSearchParams(location.search).get("name") ?? "default",
  onMessage: (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "approvals-changed") void loadApprovals();
  }
});
const { messages, sendMessage, stop, status } = useAgentChat({ agent });

const loadApprovals = useCallback(async () => {
  setApprovals(await agent.stub.listApprovals());
}, [agent]);

// Approvals can already be waiting when the page opens, and stopping the
// turn ends the run that was waiting.
useEffect(() => void loadApprovals(), [loadApprovals, status]);
```

Then render each request with its two buttons:

```tsx
{
  approvals.map((call) => (
    <div key={call.callId} role="alert">
      <p>The agent wants to run:</p>
      <pre>{JSON.stringify(call.payload, null, 2)}</pre>
      <button
        onClick={() => agent.stub.answerApproval(call.id, call.callId, true)}
      >
        Approve
      </button>
      <button
        onClick={() => agent.stub.answerApproval(call.id, call.callId, false)}
      >
        Reject
      </button>
    </div>
  ));
}
```

A request can appear while the reply is still streaming, and it is still listed after a page reload. If the user closes the tab, the wait continues, and answering later finishes the turn. Stopping the chat turn ends the waiting run and removes the request. Nothing is broadcast in that case, which is why the effect depends on `status`.

### Limits

- **A restart ends the chat turn.** If the agent restarts during the wait (a deploy, for example), the request is still listed and approving it still runs the action, but the chat turn that asked has ended and the conversation is not told. To handle long waits, see [Detaching](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#detaching) in Computer's docs. It needs `@cloudflare/computer` 0.11.5 or later and is experimental.
- **You have to opt in.** `onInterrupt` defaults to `"fail"`, which makes `ctx.interrupt()` throw.
- **Some upgrades fail waiting runs.** A new compatibility date or compatibility flags, or a Computer upgrade that changes how runs replay, fails a run that is waiting.
- **Requests come one at a time.** If a run makes several calls that need approval, even in `Promise.all`, the person is asked about them one at a time.
- **Anyone connected can approve.** The two `@callable()` methods do not check who is calling. See [List and answer requests](#list-and-answer-requests).
- **`needsApproval` does not carry over.** AI SDK tools with `needsApproval` are not exposed to generated code, including through Computer's [`forAISDKTools()`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemodetools). To require approval, write a function that calls `ctx.interrupt()`.
- **Existing approval states do not apply.** In `AIChatAgent`, the tool call shows as running (`input-available`), not as waiting for approval (`approval-requested`), so `addToolApprovalResponse` does not apply. Think's `pendingApprovals()` does not list these requests either.

## What still needs `@cloudflare/codemode`

Computer's codemode is a separate implementation with a different API. Use `@cloudflare/codemode` if you need one of these:

- [The browser executor](https://github.com/cloudflare/agents/blob/main/docs/codemode/browser.md), which runs generated code in an iframe on the page
- [Connectors](https://github.com/cloudflare/agents/blob/main/docs/codemode/connectors.md) for MCP servers and OpenAPI specs
- The helpers that build a codemode MCP server, `codeMcpServer` and `openApiMcpServer`
- [Snippets](https://github.com/cloudflare/agents/blob/main/docs/codemode/snippets.md), which are saved scripts the model can run again
- The [durable runtime](https://github.com/cloudflare/agents/blob/main/docs/codemode/runtime.md), where you mark a tool [`requiresApproval`](https://github.com/cloudflare/agents/blob/main/docs/codemode/approvals.md) instead of writing the wait yourself
- TanStack AI support

## Examples

- [`examples/workspace-chat`](https://github.com/cloudflare/agents/blob/main/examples/workspace-chat) uses a `CodemodeBackend` in an `AIChatAgent`.
- Computer's [`examples/codemode`](https://github.com/cloudflare/computer/blob/main/examples/codemode) runs ES modules through a `CodemodeBackend`, including a run that waits for an answer.
