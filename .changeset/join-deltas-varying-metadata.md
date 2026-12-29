---
"agents": patch
---

Building a chat reply no longer copies the whole message once per streamed chunk when a provider sends different `providerMetadata` on each chunk. See [Chat agents](https://developers.cloudflare.com/agents/agent-class/communication-channels/chat/chat-agents/).
