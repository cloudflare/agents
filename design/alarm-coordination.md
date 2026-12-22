# Alarm coordination

A Durable Object has one physical alarm timestamp. Lifecycle owns that
platform resource and derives it entirely from the state of the job queue it
also owns. See `lifecycle-work-queue.md` for the queue specification; this
document records the alarm-side model.

This replaces the earlier pull-based contribution model, in which each
capability implemented `getNextAlarm()` and `onAlarm()` and Scheduler was
"one alarm contributor, not the general alarm service". That decision was
deliberately reversed: Lifecycle is now the general work service, and
capabilities push jobs instead of contributing wake times.

## Domain model

- **Physical alarm** — the single timestamp stored by the Durable Object
  runtime. Only Lifecycle reads or writes it, always derived from queue
  state; queue mutations re-arm it automatically.

## How the alarm is derived

Startup also runs a wake check: when the queue holds jobs and no alarm is set,
Lifecycle re-arms from the queue. An existing alarm is left alone. Without it,
a lost alarm strands every pending job until the next queue mutation, and an
alarm can be lost: the platform retries a throwing `alarm()` six times (at
about 2, 5, 9, 18, 36 and 78 seconds) and then drops it, and user code can
call `deleteAlarm()`. Measured on a deployed Worker, 22 Nov 2026.

A re-arm reads the current alarm first and writes only when the time changes,
and deletes only an alarm that is set. Each `setAlarm()` is billed as a row
written, and most queue mutations (a push later than the earliest job, a cancel
of a later job) leave the earliest wake where it was. Inside `alarm()` the
platform has already cleared the firing alarm, so `getAlarm()` reads the
latest alarm set since (the driver's startup fallback or deadman, or one a
queue mutation during the alarm set), and the end-of-alarm re-arm writes only
when that differs from the next wake.

## Facets

A facet (a sub-agent) has no alarm: `setAlarm` in a facet rejects, and one
that is not awaited breaks the facet instance (measured, 23 Nov 2026). A
facet's Lifecycle keeps its own `cf_agents_jobs` in its own storage and
drives it with the same driver as a root. Only arming differs:

- Where a root writes `setAlarm(T)`, a facet tells its root "wake path P at
  T". It does not sync first. An outgoing call from a Durable Object waits
  for its pending writes to be confirmed (its output gate), and if a reset
  still loses a row the root was told about, the root only drives the facet
  once for nothing. The report is skipped when the time has not changed since the last one.
- The root holds one job per facet path, id `facet:<path key>`, owned by
  the Lifecycle itself under an owner id per path. A facet that keeps
  failing therefore holds back only its own wake.
- When that job fires, the root calls down the path (at most three levels)
  and the facet runs its due jobs, its host `onAlarm` included. The reply
  carries the facet's next due time. The root's job moves there, or
  completes when the facet has nothing left. A path that no longer exists
  completes it too.

## When the alarm fires

`Lifecycle.alarm()` runs the event loop: arm the deadman, drive due jobs in
due order (single-flight skip/hung-recovery, per-job retry, platform-failure
deferral, `onJobError` for terminal application failures), run host
`onAlarm()`, clear the memory-limit strike counter when no handed-off work is
outstanding, and re-arm from queue state. A job that must keep working past
its bounded return registers that work with `trackAlarmWork`; the alarm still
returns promptly, so other jobs stay live, and the handoff is classified when
it settles. The loop stops if teardown disabled alarms mid-phase.

The strike counter is written after the reset, so it only advances while the
isolate's storage still accepts writes, for example when the reset error came
from another isolate such as D1. A Durable Object's own memory-limit reset
makes every later storage call in that invocation reject, and the counter
cannot move. Chat recovery therefore bounds its own crash loops: each attempt
records itself on the incident before doing heavy work, and the next attempt
counts any record another isolate left behind
([rfc-chat-recovery-interrupted-attempts.md](./rfc-chat-recovery-interrupted-attempts.md)).
