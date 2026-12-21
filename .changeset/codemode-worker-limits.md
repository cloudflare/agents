---
"@cloudflare/codemode": patch
---

Add an optional `limits` option (`cpuMs`, `subRequests`) to `DynamicWorkerExecutor`, passed to `loader.load()` so callers can cap sandbox CPU time and subrequests.
