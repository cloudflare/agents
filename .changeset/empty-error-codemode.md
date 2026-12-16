---
"@cloudflare/codemode": patch
---

Fix Code Mode treating a run or tool call that throws an empty error message as successful; an `Error` with no message is now reported by its name.
