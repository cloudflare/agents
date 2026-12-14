---
"agents": patch
"@cloudflare/ai-chat": patch
---

`AIChatAgent` stores only the tool calls its model made: a call a client's chat request or pushed transcript adds is left out while open, a tool part without a string `toolCallId` is left out, and a stored call keeps its tool, its input and an approval answer it already has, while a client can still give a held call its result. See [Reconcile tool calls across transcript updates](https://developers.cloudflare.com/agents/agent-class/communication-channels/chat/chat-agents/#reconcile-tool-calls-across-transcript-updates).
