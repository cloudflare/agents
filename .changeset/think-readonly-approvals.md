---
"@cloudflare/think": patch
---

`approveExecution()` and `rejectExecution()` throw `Error("Connection is readonly")` when called from a readonly connection, as `setState()` does, and the call stays pending. See [Readonly connections](https://developers.cloudflare.com/agents/agent-class/readonly-connections/).
