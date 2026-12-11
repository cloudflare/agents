---
"@cloudflare/codemode": patch
---

Fix `normalizeCode()` retaining trailing semicolons and comments on arrow function expressions, which produced invalid code when wrapped as `(code)()`.
