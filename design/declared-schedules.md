# Declared schedules

**Internal.** Not a public API. Nothing new from the slim-hosts work is exposed to apps until it has shipped inside `Think` and `AIChatAgent` for a release and is shown correct ([rfc-slim-hosts.md](./rfc-slim-hosts.md#exposure)). Sibling packages import it from `agents/internal`.

Recurring work that is part of the program (a weekly report, an hourly cleanup) is declared in code, not created at runtime. `declareSchedules(scheduler, source, options)` takes a set of named entries and keeps storage in line with it. Think's `getScheduledTasks()` is built on it.

## Key decisions

- **Jobs, not rows.** Think's version kept `cf_think_scheduled_tasks` (hashes, `schedule_id`, `next_run_at`) beside a one-shot Agent schedule and had to repair the states where the two disagreed. With the job as the only record those states do not exist.
- **Retry through the job queue.** The Lifecycle driver already retries, separates platform failures (kept for the next alarm) from application failures, and lets `onJobError` return the next time. Think wrapped the action in its own in-process retry instead.

## Tradeoffs

- Declared schedules are not `Schedule`s: `list()`, `get()` and `cancel()` do not see them. `listDeclaredSchedules(scheduler)` is the read path. Cancelling one means removing it from the declaration.
- A `run` longer than the hung timeout can be taken over by the next alarm and run twice. Same rule as `every()` intervals.
- Changing a task's timing in the same deploy that upgrades from Think's table uses the old next run time once.
