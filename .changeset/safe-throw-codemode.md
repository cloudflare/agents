---
"@cloudflare/codemode": patch
---

`DynamicWorkerExecutor` and `IframeSandboxExecutor` now return `{ error, logs }` when sandbox code throws a value that cannot be converted to a string. Before, `DynamicWorkerExecutor.execute()` rejected, and `IframeSandboxExecutor` waited out its timeout on values such as `throw null`.
