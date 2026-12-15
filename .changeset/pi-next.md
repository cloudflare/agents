---
"agents": minor
---

In Pi's code mode, `web_fetch`, `web_search`, `activate_skill` and `read_skill_resource` name what each nested call acted on (`{ url, finalUrl? }`, `{ query }`, `{ name }`, `{ name?, path }`), which needs the next Pi. See [Pi harness](https://developers.cloudflare.com/agents/harnesses/pi/).

`PiSession.abort()` and `PiHarness.abort()` without an operation id resolve with `{ withdrawn }`, the queued inputs the abort withdrew, instead of `true`. See [Pi harness](https://developers.cloudflare.com/agents/harnesses/pi/).
