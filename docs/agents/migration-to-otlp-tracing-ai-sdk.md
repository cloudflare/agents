# Migrate AI SDK v6 and v7 tracing to OTLP

**OTLP tracing records content by default.** Messages, system instructions, tool definitions, tool arguments and results, and error text can contain sensitive data. For metadata only, set `content: false` beside `exporter` before sending your first request.

If you already use `wrapAISDK(ai)`, pass a tracing configuration with an
explicit exporter. Without it, the wrapper continues to write Workers custom
spans, which do not reach the agent traces view.

## Inside an Agent

```diff
-const { generateText } = wrapAISDK(ai);
+const { generateText } = wrapAISDK(ai, {
+  tracing: { exporter: this.env.OTLP }
+});
```

Agents flush automatically. If the host already has a tracing configuration,
pass that same object instead. Legacy `storeMessages` and `storeTools` still
work. To move them into `tracing`, use `messages` and `toolCalls` respectively.
`messages: false` does not disable system instructions or error descriptions.
Set `systemInstructions: false` and `errors: false` to exclude those too.

## Identify the agent and conversation

Both versions accept optional identity defaults on `tracing`. For example,
create one instance per conversation rather than repeating identity on each
model call:

```ts
const tracing = otlpTracing({
  exporter: env.OTLP,
  agentName: "booking-agent",
  agentId: "asst_123",
  conversationId: session.id
});
```

Omit fields you do not have. Do not generate a session ID for stateless calls.
The Agents overview aggregates model calls and can omit calls without a name
or session even when the trace is available. Existing per-call identity
[overrides these defaults](./observability.md#identity).

## In a plain Worker

Create an explicit instance so you can flush it after the call, even if the
model fails. Keep your existing model selection.

```ts
import * as ai from "ai";
import { otlpTracing } from "agents/observability";
import { wrapAISDK } from "agents/observability/ai";

const tracing = otlpTracing({ exporter: env.OTLP });
const { generateText } = wrapAISDK(ai, { tracing });
try {
  const result = await generateText({ model, prompt: "Hello" });
  return Response.json({ text: result.text });
} finally {
  ctx.waitUntil(tracing.flush());
}
```

For streaming, flush after the stream finishes, not just after constructing
the response.

## AI SDK v7 integration instead of wrapping

For text calls you can add an integration to the original AI SDK function:

```ts
import { cloudflareTelemetry } from "agents/observability/ai";

await ai.generateText({
  model,
  prompt: "Hello",
  telemetry: { integrations: [cloudflareTelemetry({ tracing })] }
});
```

Use one approach per call. On v7 the wrapper already adds the integration
for text calls. Keep the wrapper for `generateObject` and `streamObject` to
capture their model spans. Check for one `invoke_agent` span and a `chat`
child per model request. OTLP exports `gen_ai.response.finish_reasons` as
a list, so update queries that previously parsed a JSON string.

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
