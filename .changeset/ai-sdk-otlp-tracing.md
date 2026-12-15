---
"agents": minor
"@cloudflare/ai-chat": minor
"@cloudflare/think": minor
---

Send AI SDK GenAI spans through the `otlp` binding with `otlpTracing()`, `wrapAISDK(ai, { tracing })`, `cloudflareTelemetry()`, and the `tracing` property on `AIChatAgent` and `Think`; `tracing` accepts `{ exporter }` or an `otlpTracing()` instance with optional identity defaults (`agentName`, `agentId`, `conversationId`) and granular content controls including `systemInstructions` and `errors`, and OTLP spans write `gen_ai.response.finish_reasons` as a list. See [AI SDK tracing](https://developers.cloudflare.com/agents/api-reference/observability/#ai-sdk-tracing).
