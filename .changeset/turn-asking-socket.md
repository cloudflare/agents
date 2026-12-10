---
"agents": patch
"@cloudflare/ai-chat": patch
"@cloudflare/think": patch
---

A chat turn's `getCurrentAgent().connection` is the socket that sent the request while that socket is open, not another socket with the same id, and a turn a readonly connection asked for stays readonly for `setState()` after the connection closes.
