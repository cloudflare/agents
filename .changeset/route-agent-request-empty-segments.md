---
"agents": patch
---

`routeAgentRequest()` no longer routes paths with an empty segment before the instance name, such as `//agents/...`, and returns `null` for them. `AgentClient`, `agentFetch()` and `useAgent()` now drop leading slashes from `basePath` and `prefix`, and `addMcpServer()` from `agentsPrefix`. Older releases of these clients, and PartySocket used directly, do not, so on an upgraded server a `basePath` that starts with `/` and points at an Agent, such as `/agents/my-agent/alice`, or a `prefix` that starts with `/`, no longer reaches it: update the client or remove the slash. An MCP server added before this release with an `agentsPrefix` that starts with `/` keeps its old callback URL, which no longer routes: once it next needs authorizing, remove it with `removeMcpServer()` and add it again. See [Routing with Authentication](https://github.com/cloudflare/agents/blob/main/docs/agents/routing.md#routing-with-authentication).
