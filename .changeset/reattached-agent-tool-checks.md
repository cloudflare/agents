---
"agents": patch
---

A parent that has re-attached to awaited agent-tool runs (after its own reset, or by calling `runAgentTool` again with the `runId` of an `interrupted` run) now checks all of them at the one alarm its tree has every 9 seconds, instead of waking up to every 5 seconds for each, which could trigger Cloudflare's `RecurringDurableObjectAlarmWarning`; a child's output and result then reach it up to 9 seconds later. See [Agent tools](https://developers.cloudflare.com/agents/api-reference/agent-tools/).
