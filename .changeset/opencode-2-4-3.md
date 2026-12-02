---
"agents": minor
---

Upgrade the OpenCode harness and `agents/models/opencode` to opencode 2.4.3; upgrade `@opencode/sdk` and `@opencode/plugin` to 2.2.3 or a later 2.x at the same time, and set `config: { automations: false }` (automations don't run in a Durable Object yet) and `models: { fetch: false, snapshot: false }` (OpenCode's bundled model catalog doesn't fit in the object's memory). OpenCode migrates its tables on first start and can't be rolled back.
