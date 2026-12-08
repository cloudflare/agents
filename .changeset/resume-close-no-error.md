---
"agents": patch
---

`useAgentChat` no longer shows a lasting "WebSocket closed mid-stream" error when the socket closes while a resumed reply is replaying, as happened on slow browsers: it reconnects and resumes the reply. See [Resumable Streaming](https://github.com/cloudflare/agents/blob/main/docs/agents/resumable-streaming.md).
