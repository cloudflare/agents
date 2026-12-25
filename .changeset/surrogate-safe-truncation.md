---
"agents": patch
"@cloudflare/think": patch
---

Think's `fetch_url` body, action output previews, the browser tools' truncated results and console log lines, compaction summary prompts and `web_search` descriptions no longer cut inside a surrogate pair, so the text sent to the model stays well-formed. See [Think tools](https://github.com/cloudflare/agents/blob/main/docs/think/tools.md).
