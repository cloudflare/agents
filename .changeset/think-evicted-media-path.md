---
"@cloudflare/think": patch
---

Keep media eviction's files inside `/workspace/attachments/evicted` whatever the message ID, and keep fetched files inside `/workspace/fetched` whatever the response's content type.
