---
"@cloudflare/think": patch
"agents": patch
---

A model stream that closes without its finish signal (no error, no abort) is recovered as an interruption instead of settling the turn as completed.
