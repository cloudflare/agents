---
"agents": patch
"@cloudflare/think": patch
---

Think: `onChatResponse` now receives the stored partial reply (with its id) when a turn is stopped, instead of an empty message.
