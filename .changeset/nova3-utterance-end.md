---
"agents": patch
---

`WorkersAINova3STT` flushes buffered finalized words on `UtteranceEnd`, so utterances that never receive `speech_final` are no longer merged into the next turn or lost. `utteranceEndMs` now defaults to the larger of 1000 and `endpointingMs`, and is not sent above 5000. See [Voice providers](https://github.com/cloudflare/agents/blob/main/docs/agents/voice.md#providers).
