---
"agents": patch
---

Join runs of `tool-input-delta` chunks before building a reply message, so a large streamed tool input no longer costs quadratic CPU and memory.
