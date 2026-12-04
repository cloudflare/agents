---
"agents": minor
"@cloudflare/ai-chat": patch
"@cloudflare/think": minor
---

Upgrade `agents`, `@cloudflare/ai-chat` and `@cloudflare/think` together. See [Upgrading from ai-chat 0.12](https://github.com/cloudflare/agents/blob/main/docs/agents/chat-agents.md#upgrading-from-cloudflareai-chat-012) and [Upgrading Think from 0.24](https://github.com/cloudflare/agents/blob/main/docs/think/index.md#upgrading-from-024).

- `@cloudflare/ai-chat` and `@cloudflare/think` need `agents` 0.35.0 or later; `agents/chat` is internal and exports less.
- An agent from the previous release migrates its storage in place at its first start; rolling back afterwards is not supported.
