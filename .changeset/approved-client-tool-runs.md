---
"agents": patch
"@cloudflare/ai-chat": patch
---

`useAgentChat` runs a client tool that needs approval once the user approves it, in the tab that approved, when the tool is declared in `tools`; the reply continues once with its result. See [Combining with `needsApproval`](https://github.com/cloudflare/agents/blob/main/docs/agents/client-tools-continuation.md#combining-with-needsapproval).
