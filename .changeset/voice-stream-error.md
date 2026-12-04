---
"agents": patch
---

Voice: when a model provider reports a stream error as a plain object, its text no longer reaches a voice client's error frame on newer AI SDK 7 releases; the client gets the generic stream error, as on earlier ones. An error thrown as an `Error` or sent as a string keeps its message.
