---
"agents": minor
---

Breaking: remove `agents/schedule`, deprecated since 0.22.0; import from `agents/schedules/parser` instead (note the plural), where `getSchedulePrompt` and `scheduleSchema` keep their names, `unstable_getSchedulePrompt` is `getSchedulePrompt`, `unstable_scheduleSchema` is `scheduleSchema`, and the type `Schedule` is `ParsedSchedule` (the `Schedule` type in `agents` and `agents/schedules` is a different one). See [Parse schedules from natural language](https://developers.cloudflare.com/agents/runtime/capabilities/scheduler/#parse-schedules-from-natural-language).
