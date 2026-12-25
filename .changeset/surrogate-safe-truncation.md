---
"agents": patch
"@cloudflare/think": patch
---

Think's `fetch_url` body, action output previews and the browser tools' truncated results no longer cut inside a surrogate pair, so the text sent to the model stays well-formed. See [Think tools](https://github.com/cloudflare/agents/blob/main/docs/think/tools.md).
