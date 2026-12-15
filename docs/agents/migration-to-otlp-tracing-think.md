# Migrate Think tracing to OTLP

If your Think agent relied on Workers tracing alone, add an explicit exporter
to send GenAI spans to the agent traces view. The SDK does not discover a
binding. Here the Worker has an OTLP binding named `OTLP`.

```diff
 class Assistant extends Think<Env> {
+  tracing = { exporter: this.env.OTLP };
 }
```

Think instruments the model and tools and flushes automatically. There is
no need to wrap the model or register an AI SDK integration.

## Override identity only if needed

Think uses the class name, instance name and Durable Object ID for the agent
name, agent ID and conversation ID. To rename the agent in traces without
changing either ID:

```ts
tracing = { exporter: this.env.OTLP, agentName: "support" };
```

You can also set `agentId` and `conversationId`. Identity supplied by
`beforeTurn` still takes precedence.

## Move existing content settings

If you already set `storeMessages` and `storeTools`, you can leave those fields
in place. To move them into the tracing configuration:

```diff
 class Assistant extends Think<Env> {
-  storeMessages = true;
-  storeTools = true;
+  tracing = {
+    exporter: this.env.OTLP,
+    messages: true,
+    toolCalls: true
+  };
 }
```

Do not replace these two flags with `content: true` unless you also want full
tool definitions, system instructions and error text. To keep recording the
system prompt separately from messages, set `systemInstructions: true`. To make a runtime decision, use a callback such as
`messages: () => this.state.debugMode` if your agent has a debug flag.

Check that a turn produces one `invoke_agent` span with a `chat` child for
each model request and an `execute_tool` child for each tool execution.

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
