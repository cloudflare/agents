---
"agents": minor
---

Breaking: `PiSession.abort()` and `PiHarness.abort()` without an operation id resolve with `{ withdrawn }`, the queued inputs the abort withdrew, instead of `true`. See [Pi harness](https://developers.cloudflare.com/agents/harnesses/pi/).
