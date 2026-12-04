---
"agents": patch
"@cloudflare/ai-chat": patch
---

`useAgentChat` drops the chunks of a reply that the tab cleared. Before, a chunk that arrived after `clearHistory()` could leave the partial reply on screen, and the next message stored it again.
