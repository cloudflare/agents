---
"@cloudflare/think": patch
---

Think no longer leaves bare imports of `agents/tasks` and `agents/skills` in its build, so bundling a Think Worker stops printing "Ignoring this import because … was marked as having no side effects".
