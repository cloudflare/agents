---
"agents": patch
---

`routeAgentRequest()` no longer routes paths with empty segments before the instance name, such as `//agents/...`, and clients drop a leading slash from `basePath`. See [Routing with Authentication](https://github.com/cloudflare/agents/blob/main/docs/agents/routing.md#routing-with-authentication).
