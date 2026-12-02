---
"agents": minor
---

Add experimental `agents/observability/pi`: `piTracing()` records a pi-durable harness's runs, model requests and tool calls as OpenTelemetry GenAI spans, sent to the `otlp` binding, and `PiHarness` takes it as its `tracing` option, with the factory's options passed through the new `instrument`.
