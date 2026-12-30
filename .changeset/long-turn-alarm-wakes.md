---
"agents": patch
---

A long chat turn, fiber or Task run with sub-agents now wakes the whole tree with one alarm and one alarm write every 9 seconds, instead of one wake per sub-agent with three writes each, which could trigger Cloudflare's `RecurringDurableObjectAlarmWarning`; see [Durable execution](https://developers.cloudflare.com/agents/agent-class/durable-execution/).
