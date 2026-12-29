---
"@cloudflare/think": patch
---

Support `@cloudflare/computer` 0.11 beside 0.10: the peer range is now `^0.10.0 || ^0.11.0`. Workspace files carry over when an app moves from 0.10 to 0.11, but a `CodemodeBackend` run with `onInterrupt: "replay"` or `"restart"` that the deploy interrupts fails instead of resuming. That includes a run waiting for an answer: `runtime.pending()` still lists it and `runtime.respond()` accepts the answer, but the run then fails and the approved call does not run, so answer or end waiting runs before you deploy. See [Resume runs after a restart](https://developers.cloudflare.com/agents/tools/filesystem/#resume-runs-after-a-restart).
