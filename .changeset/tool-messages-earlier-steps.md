---
"@cloudflare/think": patch
"agents": patch
---

Think: the `messages` a tool's `execute`, its `needsApproval` and the `beforeToolCall`/`afterToolCall` hooks get include the turn's earlier steps again, as in 0.24.
