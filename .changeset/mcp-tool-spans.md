---
"agents": patch
---

`execute_tool` spans describe the MCP call a tool makes: the server, client, outcome and response size. Their `gen_ai.tool.type` is now `extension`, not `function`. With the AI SDK and Think, `error.type` is now `tool_error` for a `getAITools()` tool's `isError` result and the JSON-RPC code for a JSON-RPC error; other failures still record the error's class. `piTracing()` gains `identifyTool` to name and type tool calls, and `state` to keep its answers across restarts. See [Observability](https://developers.cloudflare.com/agents/api-reference/observability/).
