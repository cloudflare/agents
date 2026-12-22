---
"@cloudflare/codemode": patch
---

`DynamicWorkerExecutor.execute()` now returns `{ error, logs }` instead of rejecting when sandbox code throws a value that cannot be converted to a string.
