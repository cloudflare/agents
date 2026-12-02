---
"@cloudflare/voice-deepgram": patch
---

Fix `DeepgramSTT` failing to connect on Workers: the WebSocket upgrade now uses an `https://` URL, because `fetch()` rejects `wss://` URLs.
