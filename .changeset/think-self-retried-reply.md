---
"@cloudflare/think": patch
---

A Think messenger in `conversation: "self"` mode now posts the recovered answer, not `emptyResponseText`, when a stalled model call is retried: the channel hears of the reply the turn stores.
