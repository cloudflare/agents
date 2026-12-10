---
"agents": patch
---

Deleting a sub-agent (`dynamicAgents.delete()`, `clearAgentToolRuns()` or a child's `destroy()`) no longer aborts the child while its calls are still closing, so Workers Observability and tail traces stop recording `WorkerRuntimeError: Worker invocation ended with exception`.
