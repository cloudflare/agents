---
"agents": patch
---

MCP requests that need the user to authorize at the same time now all throw `MCPAuthorizationRequiredError` with the link; one of them could throw a plain `UnauthorizedError` instead. See [OAuth](https://developers.cloudflare.com/agents/model-context-protocol/guides/oauth-mcp-client/).
