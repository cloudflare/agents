---
"@cloudflare/codemode": patch
---

- `codeMcpServer` no longer throws on Workers when an upstream tool declares an `outputSchema`.
- Types generated from JSON Schema group unions correctly, and a `type` list such as `["array", "null"]` keeps its `items`.
