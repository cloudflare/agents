---
"agents": patch
"@cloudflare/ai-chat": patch
---

`AIChatAgent`: approving a call to a tool the client declared no longer starts a continuation the AI SDK refuses, even when the client asks to continue; the reply waits for the client's result, with no error frame.
