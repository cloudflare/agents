---
"agents": patch
---

On Pi 1.8, the Pi session store migrates when it opens (an earlier Pi refuses a migrated store, so roll forward), and Pi refuses an empty `operationId` or one with a lone surrogate or NUL. See [Pi harness](https://github.com/cloudflare/agents/blob/main/docs/agents/harnesses/pi.md).
