---
"agents": patch
---

`useAgentChat` now keeps waiting for a step's continuation when several of its tool calls are answered before the server's `cf_agent_stream_resume_none` for the first answer arrives. Before, the continuation reached the tab through the fallback path, where its first chunks could be lost and a finished tool call stayed shown as running. See [Human in the Loop](https://github.com/cloudflare/agents/blob/main/docs/agents/human-in-the-loop.md#ai-tool-approval-with-needsapproval).
