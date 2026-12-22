# Migrating AI SDK tracing to the OTLP binding

New to tracing? [Trace your first agent turn](./getting-started-with-tracing.md) walks through setup from the Worker binding to the dashboard.

**OTLP tracing records content by default.** Messages, system instructions, tool definitions, tool arguments and results, and error text can contain sensitive data. For metadata only, set `content: false` beside `exporter` before sending your first request.

Workers custom spans no longer carry GenAI agent spans into the agent traces
view. Send those spans to the `otlp` binding by setting `tracing` on the
surface that produces them: `Think`, `AIChatAgent`, `wrapAISDK` or
`cloudflareTelemetry`.

- [Migrate Think tracing to OTLP](./migration-to-otlp-tracing-think.md)
- [Migrate AIChatAgent tracing to OTLP](./migration-to-otlp-tracing-ai-chat.md)
- [Migrate AI SDK v6 and v7 tracing to OTLP](./migration-to-otlp-tracing-ai-sdk.md)
- [Review PiHarness and pi-durable content defaults](./migration-to-otlp-tracing-pi.md)

Each AI SDK integration accepts either a tracing configuration object with an explicit
`exporter`, or an `otlpTracing()` instance from `agents/observability`:

```ts
// A configuration object.
const config = {
  exporter: env.OTLP
};

// An explicit tracing instance.
const tracing = otlpTracing({ exporter: env.OTLP });
```

The SDK does not discover a binding. Declare an `otlp` binding in your Worker
and pass it as `exporter` (the name is yours to choose, such as `env.OTLP`), or
pass another sink with `ingest()`, such as `memoryExporter()` in tests. The
`otlpTracing()` function throws if `exporter` is missing.

Configuration objects are cached by identity. When more than one surface needs
to share one tracing, pass the same object (or the same `otlpTracing()`
instance); a copy or a new object creates a separate tracing. Inside an Agent,
spans that end during a request, RPC call or alarm are flushed under
`ctx.waitUntil` automatically. In a plain Worker, create an `otlpTracing()`
instance so you can call `ctx.waitUntil(tracing.flush())` after the work that
ends spans.

Enable agent tracing for your account in [Observability settings](https://dash.cloudflare.com?to=/:account/observability/settings).
If you previously added an `agents` block under `observability` in your Wrangler
configuration, remove it. `cloudflare.config.ts` does not support that block
yet, so a project that you run with `cf` has nothing to remove. Keep the OTLP
binding and your Workers trace settings.
For the full span and attribute reference, refer to
[AI SDK tracing](./observability.md#ai-sdk-tracing).

## Identity defaults

No identity changes are required for hosted agents. To override one field,
add it next to `exporter`, for example `{ exporter: env.OTLP, agentName: "support" }`.
The AI SDK integrations also accept `agentId` and `conversationId`. Existing
per-call values take precedence. See [Identity](./observability.md#identity).

## Content options

The AI SDK tracing configuration accepts these content options:

| Option               | What it records                                                                     |
| -------------------- | ----------------------------------------------------------------------------------- |
| `content`            | Every category that is not set on its own                                           |
| `systemInstructions` | Per-request instructions on `chat`, separate from `gen_ai.input.messages`           |
| `errors`             | Error descriptions in OTLP span statuses, up to 500 characters                      |
| `messages`           | Model input and output messages on `chat` spans                                     |
| `tools`              | Full tool definitions on `chat` spans, including descriptions and parameter schemas |
| `toolCalls`          | Tool arguments and results on `execute_tool` spans                                  |

To exclude system instructions and error descriptions while keeping the other categories:

```ts
tracing = {
  exporter: this.env.OTLP,
  systemInstructions: false,
  errors: false
};
```

To allow only messages, set `content: false, messages: true`. Failed operations still
record error type and status without `errors`. These switches cannot redact
secrets repeated in ordinary model output or other recorded payloads.

Each option is a `boolean` or a function returning a boolean (`() => boolean`),
read as spans are written. A callback that throws records nothing for that
category. Tool calls always record their tool name, even when `tools` is off.
With `tools: false`, tool definitions include only the type and name.

For each category, precedence is the category option, then `content`, then the
legacy `storeMessages` or `storeTools` option where one exists, then `true` for OTLP.
The legacy `storeTools` option maps only to `toolCalls`; it does not record tool
definitions. Use `tools: false` to exclude descriptions and schemas.
