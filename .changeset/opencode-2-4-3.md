---
"agents": minor
---

Upgrade the OpenCode harness and `agents/models/opencode` to opencode 2.4.3; upgrade `@opencode/sdk` and `@opencode/plugin` to 2.2.3 or a later 2.x at the same time, and set `models: { fetch: false, snapshot: false }` when your models come from `ai.plugin` (OpenCode's bundled model catalog doesn't fit in the object's memory) and, on 2.4.0 or later, `config: { automations: false }` (automations don't run in a Durable Object yet). OpenCode migrates its tables on first start and can't be rolled back.
