---
"agents": patch
---

Approving one of several tool calls of the same step with `autoContinue` no longer tells the tab that nothing is left to resume (`cf_agent_stream_resume_none`) while a sibling call still waits for approval. The tab keeps waiting, and is offered the continuation once the last call of the step is answered. Before, the continuation reached the tab through the fallback path, where its first chunks could be lost and a finished tool call stayed shown as running. See [Human in the Loop](https://github.com/cloudflare/agents/blob/main/docs/agents/human-in-the-loop.md#ai-tool-approval-with-needsapproval).
