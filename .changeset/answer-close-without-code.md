---
"agents": patch
---

An agent now answers a WebSocket close that has no status code (`onClose` gets code `1005`). Before, the client's close never completed: each `McpAgent` Streamable HTTP `POST` kept its Worker invocation open after the response was sent, and a WebSocket client that called `close()` without a code got `1006` after a timeout. See [HTTP & WebSockets](https://github.com/cloudflare/agents/blob/main/docs/agents/http-websockets.md#connection-lifecycle).
