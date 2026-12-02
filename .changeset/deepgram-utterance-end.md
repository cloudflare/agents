---
"@cloudflare/voice-deepgram": patch
---

Request `utterance_end_ms` (new `utteranceEndMs` option, default 1000) and flush buffered finalized segments on `UtteranceEnd`, so utterances that never receive `speech_final` are no longer merged into the next turn or lost.
