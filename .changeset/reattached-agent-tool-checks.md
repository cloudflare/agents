---
"agents": patch
---

A parent that was reset while awaited agent-tool runs were still running now checks all of them at the one alarm its tree has every 9 seconds, instead of waking up to every 5 seconds for each, which could trigger Cloudflare's `RecurringDurableObjectAlarmWarning`; a child's output and result then reach it up to 9 seconds later. See [Agent tools](https://developers.cloudflare.com/agents/api-reference/agent-tools/).
