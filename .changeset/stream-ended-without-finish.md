---
"@cloudflare/think": patch
"agents": patch
---

In Think (and `ThinkHarness`), a model stream that closes without its finish signal (no error, no abort) is recovered as an interruption instead of settling the turn as completed. A model's stream must end with its `finish` part: a hand-written mock model that closes without one is now tried again.
