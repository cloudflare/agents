---
"agents": minor
---

Remove four import paths that have only thrown an error since 0.3.2; install `@cloudflare/ai-chat` and import from it instead: `agents/ai-chat-agent` is now `@cloudflare/ai-chat`, `agents/ai-react` is `@cloudflare/ai-chat/react`, `agents/ai-types` is `@cloudflare/ai-chat/types`, and `agents/ai-chat-v5-migration` is `@cloudflare/ai-chat/ai-chat-v5-migration`. See [Chat agents](https://developers.cloudflare.com/agents/agent-class/communication-channels/chat/chat-agents/).
