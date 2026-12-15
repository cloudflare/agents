---
"agents": minor
"@cloudflare/ai-chat": minor
"@cloudflare/think": minor
---

Send AI SDK GenAI spans through the `otlp` binding with `otlpTracing()`, `wrapAISDK(ai, { tracing })`, `cloudflareTelemetry()`, and the `tracing` property on `AIChatAgent` and `Think`; `tracing` accepts `{ exporter }` or an `otlpTracing()` instance with optional identity defaults. OTLP tracing, including `PiHarness` and `piTracing()`, now records messages, system instructions, tool definitions, tool payloads and error text by default. Set `content: false` to retain metadata only or disable individual categories. See [AI SDK tracing](https://developers.cloudflare.com/agents/api-reference/observability/#ai-sdk-tracing).
