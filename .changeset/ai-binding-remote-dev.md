---
"agents": patch
"@cloudflare/think": patch
"@cloudflare/ai-chat": patch
---

Think's missing-`AI`-binding error, the web fetch and search doc comments, and the Think and ai-chat READMEs now show `bindings.ai({ dev: { remote: true } })`, which model calls need under `cf dev`. See [Configuration](https://github.com/cloudflare/agents/blob/main/docs/agents/configuration.md#ai).
