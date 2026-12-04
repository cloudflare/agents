---
"@cloudflare/think": patch
"agents": patch
---

Think: a turn stopped while its `beforeTurn` hook is still running no longer makes a model call when the hook returns.
