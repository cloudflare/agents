# Workflows

**Internal.** Not a public API. Nothing new from the slim-hosts work is exposed to apps until it has shipped inside `Think` and `AIChatAgent` for a release and is shown correct ([rfc-slim-hosts.md](./rfc-slim-hosts.md#exposure)). It is not exported at all: `Agent` installs it and delegates its public methods to it.

It tracks and controls [Cloudflare Workflows](https://developers.cloudflare.com/workflows/) instances. Workflows is a separate product: the instances run on the Workflows service, not in the agent's Durable Object. This module is not an execution engine. It starts instances, sends them events, pauses, resumes, terminates and restarts them, and keeps a local record of each one. For durable multi-step work that runs inside the Durable Object (steps journaled in its SQLite, retries, durable sleeps), use [Tasks](./rfc-fibers.md) instead. Use Workflows when the work should run outside the object, for long or heavy pipelines, or when you already have a Workflow.

## Tradeoffs

- `approveWorkflow()` and `rejectWorkflow()` send their event through the capability, not through `this.sendWorkflowEvent()`. A subclass override of `sendWorkflowEvent()` no longer sees approvals.
- The control methods read the record through the capability, not `this.getWorkflow()`, so a subclass override of `getWorkflow()` changes what it returns, not which instance a control call acts on.
