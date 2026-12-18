---
"agents": patch
---

Fix tool calls that reported progress and were then interrupted (in chat hosts and the Think harness) or failed keeping the stale `output` and `preliminary` fields on their `output-error` part, which made the AI SDK reject the whole message.
