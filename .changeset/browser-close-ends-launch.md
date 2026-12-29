---
"agents": patch
---

`Browser.close()` now also ends a browser that is still launching: it ends every use that began before it, so a `resolve()` or `connect()` still in progress rejects, and the next call starts a new browser. See [Browse the web](https://github.com/cloudflare/agents/blob/main/docs/agents/browse-the-web.md#live-view-and-closing).
