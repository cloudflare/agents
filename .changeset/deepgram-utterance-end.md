---
"@cloudflare/voice-deepgram": patch
---

Request `utterance_end_ms` (new `utteranceEndMs` option, default the larger of 1000 and `endpointingMs`, omitted above 5000) and flush buffered finalized segments on `UtteranceEnd`, so utterances that never receive `speech_final` are no longer merged into the next turn or lost. See the [Deepgram provider README](https://github.com/cloudflare/agents/blob/main/voice-providers/deepgram/README.md).
