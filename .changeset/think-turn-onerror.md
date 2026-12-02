---
"@cloudflare/think": patch
---

`TurnConfig` takes an `onError`, forwarded to the turn's `streamText`, so a subclass can replace the AI SDK default that logs the raw provider error, including the full prompt (#2891).
