---
"agents": patch
---

Fixes.

- Work cut off by a reset resumes within seconds, a failing job stops retrying and reaches `onJobError`, and jobs work in sub-agents.
- `AgentWorkflow` runs and stubs, the MCP RPC transport and `getAgentByName` survive an Agent reset.
- Sub-agents: many started at once no longer stall, they work under a jurisdiction, and `deleteSubAgent()` empties their storage.
- Agent-tool runs cut off by a reset re-attach to their child and end once; a run whose child cannot stay up ends `error`.
- A tab joining a running reply gets live chunks and each request's end once, also after a stop or a reconnect.
- The MCP client refuses more private addresses, `.internal` names and URLs with credentials.
- Voice: a provider's stream error sent as a plain object reaches a voice client as the generic stream error on newer AI SDK 7 releases.
- x402: payment caps, offer selection and UTF-8 tokens are fixed; with `@x402/core` 2.23+ upgrade `@x402/core` and `@x402/evm` together.
