---
"agents": minor
---

Remove the experimental `agents/experimental/webmcp` entry point (`registerWebMcp`) and its example. It registered tools on `navigator.modelContext`, but the [WebMCP draft](https://webmachinelearning.github.io/webmcp/) now uses `document.modelContext`. WebMCP support will return in the SDK's browser tools. Until then, register tools in the page with `document.modelContext.registerTool()`, as the [WebMCP React example](https://github.com/cloudflare/agents/tree/main/examples/webmcp-react) does.
