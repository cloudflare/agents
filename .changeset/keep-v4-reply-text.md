---
"@cloudflare/ai-chat": patch
---

Chats stored by AI SDK v4 are converted without losing data: before, a reply that also had reasoning or tool calls lost its text, and attachments and annotations could be dropped. v4 tool calls, files, reasoning and sources inside `parts`, and `data` messages, now get their current form, so they no longer make the chat's next model call fail. Attachments (`experimental_attachments`) and annotations stay on the message as they were. Data already dropped by an earlier upgrade is not recovered. See [Migrating to AI SDK v6](https://github.com/cloudflare/agents/blob/main/docs/agents/migration-to-ai-sdk-v6.md).
