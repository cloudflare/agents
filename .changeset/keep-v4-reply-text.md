---
"@cloudflare/ai-chat": patch
---

Chats stored by AI SDK v4 keep data that converting them used to drop: the text of a reply that also had reasoning or tool calls, and a message's attachments (`experimental_attachments`) and annotations, which stay on the message as they were. v4 tool calls, files, reasoning and sources inside `parts`, and `data` messages, get their current form, and tool calls made one after another stay separate steps. v4 parts still stored in chats an earlier version converted are read in their current form too, so they no longer make a model call fail. Two things are still dropped: a provider's reasoning signatures and redacted reasoning. Data an earlier version already dropped is not recovered. See [Migrating to AI SDK v6](https://github.com/cloudflare/agents/blob/main/docs/agents/migration-to-ai-sdk-v6.md).
