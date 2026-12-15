# Migrate AIChatAgent tracing to OTLP

**OTLP tracing records content by default.** Messages, system instructions, tool definitions, tool arguments and results, and error text can contain sensitive data. For metadata only, set `content: false` beside `exporter` before sending your first request.

If you previously relied on Workers tracing, set an explicit exporter on the
agent for the turn span. To include model and tool spans, also pass the same
configuration object to `wrapAISDK` inside the agent. Move a module-level
wrapper into the agent so it can use the agent's configuration.

```diff
 import * as ai from "ai";
 import { wrapAISDK } from "agents/observability/ai";

-const { streamText } = wrapAISDK(ai);
 class Chat extends AIChatAgent<Env> {
+  tracing = { exporter: this.env.OTLP };
+
   async onChatMessage() {
+    const { streamText } = wrapAISDK(ai, { tracing: this.tracing });
     return streamText({ model, messages, tools }).toUIMessageStreamResponse();
   }
 }
```

If you imported `streamText` directly from `ai`, use the wrapped function
instead. The same applies to `generateText`. A direct call without an
integration does not produce model or tool spans.

By default the agent name is the class name and both IDs are the instance
name. Set `agentName`, `agentId` or `conversationId` next to `exporter` to
override just that field. For example, `tracing = { exporter: this.env.OTLP,
agentName: "support" }` keeps both IDs. Wrapped model and tool calls inherit
the turn's identity unless the call supplies its own.

To record messages without system instructions or error text, set
`systemInstructions: false, errors: false` on `this.tracing`. To keep only
messages, set `content: false, messages: true` instead.

Reuse `this.tracing`, not a copy. The agent flushes automatically. To verify
the migration, send one chat message: the model's `chat` span should be a
child of the turn's `invoke_agent` span, not part of a separate trace.

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
