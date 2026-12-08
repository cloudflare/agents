---
"agents": patch
---

`routeAgentRequest()` no longer routes paths with an empty segment before the instance name, such as `//agents/...`. `AgentClient`, `agentFetch()` and `useAgent()` now drop a leading slash from `basePath`, but older releases of them and PartySocket used directly do not, so their requests stop reaching `routeAgentRequest()` when `basePath` starts with `/`: update the client or remove the slash. Remove a leading slash from a client `prefix` option or an MCP `agentsPrefix` too, which break the same way. See [Routing with Authentication](https://github.com/cloudflare/agents/blob/main/docs/agents/routing.md#routing-with-authentication).
