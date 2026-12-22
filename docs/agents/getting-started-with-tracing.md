# Trace your first agent turn

Start with a Worker that already answers a message. You will send one turn to the Cloudflare dashboard and check which model and tools ran. If you need an agent first, [build a Think agent](https://github.com/cloudflare/agents/blob/main/docs/think/getting-started.md) with `@cloudflare/think`.

If you already collect traces, see [Migrate to OTLP tracing](./migration-to-otlp-tracing.md) for the changes to your integration.

**OTLP tracing records content by default.** Messages, system instructions, tool definitions, tool arguments and results, and error text can contain sensitive data. For metadata only, set `content: false` beside `exporter` before sending your first request.

## 1. Enable agent tracing and configure the Worker

Enable agent tracing for your account in [Observability settings](https://dash.cloudflare.com?to=/:account/observability/settings).

Merge these settings into your Worker configuration in `cloudflare.config.ts`. Keep your existing bindings and any other observability settings.

```ts
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    // ...your existing settings
    env: {
      OTLP: bindings.otlp()
    },
    observability: {
      enabled: true,
      traces: { enabled: true }
    }
  }
});
```

The binding gives your code an exporter named `env.OTLP`. Enabling Workers traces alone does not send model calls to that view.

Regenerate your Worker types:

```sh
npx cf workers types
```

## 2. Choose one integration

Use the row that matches how you call the model. You do not need a separate OpenTelemetry SDK.

| Your application                        | Where to configure tracing                                 | Who flushes spans                                           |
| --------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------- |
| [Think](#think)                         | `tracing` on your class                                    | Think                                                       |
| [AIChatAgent](#aichatagent)             | `tracing` on your class and the same object in `wrapAISDK` | AIChatAgent                                                 |
| [AI SDK v6 or v7](#ai-sdk-v6-or-v7)     | `wrapAISDK`, or `cloudflareTelemetry` for v7 text calls    | The Agent during an Agent invocation; you in a plain Worker |
| [PiHarness](#piharness)                 | `tracing` and the factory's `instrument` helper            | PiHarness                                                   |
| [Direct pi-durable](#direct-pi-durable) | `piTracing` when opening the harness                       | You                                                         |

### Think

Add one field to your existing `Think` class. Keep your model, tools, and turn handlers unchanged.

```ts
tracing = { exporter: this.env.OTLP };
```

Think instruments its own model calls. You do not need to wrap the AI SDK.

### AIChatAgent

Import the AI SDK namespace and `wrapAISDK` in your server module:

```ts
import * as ai from "ai";
import { wrapAISDK } from "agents/observability/ai";
```

Add `tracing` to your class and use the wrapped `streamText` in your existing handler. Keep your current model, messages, tools, and response handling.

```ts
tracing = { exporter: this.env.OTLP };

async onChatMessage() {
  const { streamText } = wrapAISDK(ai, { tracing: this.tracing });
  return streamText({ model, messages, tools }).toUIMessageStreamResponse();
}
```

Share the same object, not a copy. The agent opens the turn span, and the wrapper adds model and tool calls beneath it. Calling `ai.streamText` directly skips the wrapper.

### AI SDK v6 or v7

In a plain Worker, add these imports to the server module:

```ts
import * as ai from "ai";
import { otlpTracing } from "agents/observability";
import { wrapAISDK } from "agents/observability/ai";
```

In your `fetch` handler, wrap your existing `generateText` call. Keep your current `model` and `prompt`:

```ts
const tracing = otlpTracing({
  exporter: env.OTLP,
  agentName: "SupportAgent",
  conversationId
});
const { generateText } = wrapAISDK(ai, { tracing });

try {
  const result = await generateText({ model, prompt });
  return new Response(result.text);
} finally {
  ctx.waitUntil(tracing.flush());
}
```

Use your application's conversation ID across turns. Omit `conversationId` for a stateless request. For streaming, flush after the stream finishes, not when `streamText` returns. For v7 text calls, you can [use `cloudflareTelemetry` instead of wrapping](./migration-to-otlp-tracing-ai-sdk.md#ai-sdk-v7-integration-instead-of-wrapping). Choose one approach to avoid duplicate spans.

### PiHarness

Set `tracing` on `PiHarness` and pass the options you give `Harness.open` through the factory's `instrument` helper. Keep your existing models and registry.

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

### Direct pi-durable

If you open a `pi-durable` harness yourself, import `piTracing` from `agents/observability/pi`. Pass your options through `instrument` and call `observe` on each harness you open:

```ts
const tracing = piTracing({ exporter: this.env.OTLP });
const harness = await Harness.open(
  storage,
  tracing.instrument({ models, registry }),
  context
);
tracing.observe(harness);
```

After the request or alarm runs the harness work, call `this.ctx.waitUntil(tracing.flush())` in your Durable Object. See [Pi tracing](./observability.md#pi-tracing) for the full lifecycle.

## 3. Send a message and find the trace

Deploy the Worker:

```sh
npx cf deploy
```

Send a message to the deployed agent through your usual client. For example, if your agent has a weather tool, ask it to check the current temperature in London.

Open [Agents in the Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/agents), select your agent, and open its latest trace. A turn that calls a tool and then summarizes the result looks like this:

```text
invoke_agent WeatherAgent
├── chat <model>
├── execute_tool getWeather
└── chat <model>
```

A turn without a tool call may have only one `chat` span. Check the model name, duration, and token usage when reported by the provider. Unless you disabled message recording, the `chat` span also contains the input and output messages.

If the trace is missing or incomplete, allow a few minutes for indexing. Check the account and time range. Confirm that agent tracing is enabled for the account, the deployed Worker has the OTLP binding, and the model call goes through the integration you configured. In a plain Worker, check that you flush after the work finishes.

## 4. Limit what you record

To exclude system instructions and error descriptions but keep messages and tool payloads, use:

```ts
tracing = { exporter: this.env.OTLP, systemInstructions: false, errors: false };
```

To record only messages, start with `content: false` and set `messages: true`. Category settings override `content`.

Review the [content controls](./migration-to-otlp-tracing.md#content-options) for all five categories. A category switch cannot remove sensitive text repeated in another recorded field.
