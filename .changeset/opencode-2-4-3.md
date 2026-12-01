---
"agents": minor
---

Upgrade the OpenCode harness and `agents/models/opencode` to opencode 2.4.3; upgrade `@opencode/sdk` and `@opencode/plugin` to 2.2.3 or a later 2.x at the same time, and on 2.4.0 or later set `config: { automations: false }`, since automations don't run in a Durable Object yet. OpenCode migrates its tables on first start and can't be rolled back.
