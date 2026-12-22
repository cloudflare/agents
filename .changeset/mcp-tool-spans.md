---
"agents": minor
---

`execute_tool` spans describe the MCP call a tool makes: the server, client, outcome and response size. Their `gen_ai.tool.type` is now `extension`, not `function`, and a failed call's `error.type` is `tool_error` or the JSON-RPC error code, not the error's class. `piTracing()` gains `identifyTool` to name and type tool calls, and `state` to keep its answers across restarts. See [Observability](https://developers.cloudflare.com/agents/api-reference/observability/).
