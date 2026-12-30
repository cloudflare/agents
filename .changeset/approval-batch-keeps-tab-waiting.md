---
"agents": patch
"@cloudflare/ai-chat": patch
---

A tab that approves or answers one tool call of a step while another call of that step still waits, asking to continue, is no longer sent `cf_agent_stream_resume_none`: it keeps waiting, and is offered the continuation once the step's last call is answered. Before, it lost the continuation's stream and could show a tool call that had succeeded as still running. See [Combining with `needsApproval`](https://github.com/cloudflare/agents/blob/main/docs/agents/client-tools-continuation.md#combining-with-needsapproval).
