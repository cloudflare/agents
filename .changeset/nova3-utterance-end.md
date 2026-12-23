---
"agents": patch
---

`WorkersAINova3STT` flushes buffered finalized words on `UtteranceEnd`, so utterances that never receive `speech_final` are no longer merged into the next turn or lost.
