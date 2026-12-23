---
"agents": patch
"@cloudflare/think": patch
---

Think's missing-`AI`-binding error and the web fetch and search doc comments now show `bindings.ai({ dev: { remote: true } })`, which model calls need under `cf dev`. See [Configuration](https://github.com/cloudflare/agents/blob/main/docs/agents/configuration.md#ai).
