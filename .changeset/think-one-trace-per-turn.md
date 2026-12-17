---
"agents": patch
---

Think turns traced with `tracing` are now one `invoke_agent` span in one trace across recovery attempts and retries, instead of one trace per attempt. See [What a Think trace shows](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#what-a-think-trace-shows).
