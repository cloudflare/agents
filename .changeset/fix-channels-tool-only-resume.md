---
"agents": patch
---

Fix channels reporting an interrupted answer when a Durable Object reset cut a response after a completed tool call and before any text (or after only blank text). The reader now waits for the response that continues the turn, so the user gets only the recovered reply.
