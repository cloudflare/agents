---
"@cloudflare/codemode": patch
---

`DynamicWorkerExecutor.execute()` now returns `{ result: undefined, error }` when the code has a syntax error. Before, it rejected. Code that stops too early, such as a function missing its closing brace, reports `Unexpected end of input` instead of a token the author never wrote. See [Codemode](https://github.com/cloudflare/agents/blob/main/docs/codemode/index.md).
