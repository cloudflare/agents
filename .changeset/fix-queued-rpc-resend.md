---
"agents": patch
---

Fix `AgentClient.call()` re-sending a queued RPC on a later connection after it had already rejected (timeout or `close()`) while offline, which could run it twice.
