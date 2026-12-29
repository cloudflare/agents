---
"agents": patch
"@cloudflare/ai-chat": patch
---

Run `sanitizeMessageForPersistence()` on incoming user messages (chat requests and `saveMessages()`) before they are stored, as it did before 0.12.4.
