---
"agents": patch
---

`Browser.close()` now also ends a browser that is still launching: it ends every use that began before it, so a `resolve()` or `connect()` still in progress rejects, and the next call starts a new browser. This changes what such a call gets: before, a `resolve()` or `connect()` caught mid-launch by `close()` still returned its new browser, which `close()` had not closed. It now rejects with `Browser "<name>" was closed while it was starting or connecting. Call again to start a new browser.`, and the browser it launched is closed without becoming the browser for that name. See [Browse the web](https://github.com/cloudflare/agents/blob/main/docs/agents/browse-the-web.md#live-view-and-closing).
