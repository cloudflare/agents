# Migrate Think tracing to OTLP

**OTLP records content by default.** For metadata only, add `content: false` beside `exporter` before deploying.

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

Legacy `storeMessages` and `storeTools` still control their own categories.
To keep recording only those categories, disable the others with `content: false`:

```diff
 class Assistant extends Think<Env> {
-  storeMessages = true;
-  storeTools = true;
+  tracing = {
+    exporter: this.env.OTLP,
+    content: false,
+    messages: true,
+    toolCalls: true
+  };
 }
```

To make a runtime decision, use a callback such as `messages: () => this.state.debugMode` if your agent has a debug flag.

Check that a turn produces one `invoke_agent` span with a `chat` child for
each model request and an `execute_tool` child for each tool execution.

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
