---
"agents": patch
---

Fix interrupted tool calls that had reported preliminary output keeping the stale `output` and `preliminary` fields once turned into `output-error`, which made the AI SDK reject the whole message.
