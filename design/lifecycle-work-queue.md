# Lifecycle job queue

Lifecycle owns the Durable Object's queue of durable work, not just its
physical alarm timestamp. The thing in the queue is a **job**: a serialisable
callback address — the owning capability plus a function name (`fn`) — with a
due time (epoch milliseconds) and a payload. Capabilities and the host push
jobs; Lifecycle runs the alarm as an event loop that drives due jobs in
timestamp order, applies retry policy, and re-arms the physical alarm from
queue state.

This replaced the pull-based alarm-contribution model (`getNextAlarm()` +
capability `onAlarm()`), which was removed outright rather than kept
alongside. `alarm-coordination.md` records the alarm-side model.

## Storage

There are no lanes today. A lane, if it arrives, is just a named queue —
the `capability` column already partitions the table into one lane per
owner, and a finer queue-name field can subdivide later without schema
upheaval.

## The dispatch contract

Six named rules define what a job owner can and cannot rely on:

1. **Job ids are scoped to their owner.** Every queue verb — push
   included — sees only the owner's own jobs. A same-id push replaces the
   owner's job; a push whose id belongs to another owner throws instead
   of clobbering. (Tasks additionally prefixes its wake jobs `task:` so
   caller-selected run ids stay inside its own namespace.)
2. **Dispatch must be bounded.** The event loop drives due jobs inline
   and in order, so one long `onJob` delays every other job on the
   object — this is the queue's biggest behavioral bet, learned the hard
   way in the chat replatform. Detach unbounded work (start it, persist
   durable evidence, return) rather than awaiting it in the hook. The
   driver cannot safely abandon owner code, so the rule is enforced by
   visibility: a dispatch that outlives the job's `hungTimeoutSeconds`
   (default 30s) logs a warning and emits `job:slow_dispatch`. Work that must
   continue after a bounded handoff registers its promise with
   `trackAlarmWork()` so it remains part of the current alarm's breaker domain.
3. **Newer pushes win over drive results.** Every change of a job's
   durable intent (`push()`, `reschedule()`, `cancel()`, the breaker's
   retimes), and a takeover of a hung single-flight job, bumps its
   in-memory revision, which exists only while a dispatch of that job is
   in flight. A dispatch records the revision when it claims the job; a
   retry runs, and `applyOutcome` applies a drive result, only while the
   revision is unchanged. Another dispatch of the
   same unchanged job (overlapping alarms) does not bump it. Each dispatch
   still sets the durable `running` marker, which single-flight skipping
   and hung recovery read. The drive loop also refetches each
   due job before claiming it, so a job replaced earlier in the same
   alarm cycle dispatches with fresh data — or, if no longer due, is
   skipped. An owner can therefore never lose a wake it explicitly
   pushed mid-drive. Owners that both push and return outcomes for the
   same job (Tasks) should derive both from the same durable state so
   they always agree.
4. **A reset stops the drive loop; a transient failure holds back only
   its owner.** A superseded isolate, a storage reset or a memory-limit
   reset condemns the isolate: the driver preserves the failing job and
   re-throws, and the remaining due jobs wait for a fresh invocation (or
   the breaker engages). A downstream stub's upgrade error matches the same
   pattern and also stops the loop; the two cannot be told apart. Any other
   platform-class failure (a `retryable` error, "Network connection lost.")
   belongs to something the job called. The driver keeps that job and its
   time, skips the rest of that owner's due jobs, and drives every other
   owner's. The alarm re-arms with the held owner's jobs no sooner than
   30 s out, and then still fails, so the failure is visible. Keeping the
   times keeps an owner's order: a Queue item behind a deferred one does
   not run first, and `list()` order does not change. The hold has a limit:
   once a job has kept failing this way for 15 minutes (`held_since`, set at
   its first hold and cleared by any other outcome or a push), an owner with
   `onJobError` gets the error as a terminal failure, so a callee that never
   recovers cannot block a Queue forever. Owners without `onJobError` keep
   being held; their job may be their only wake. Before this rule, one
   such job stopped every job behind it, of every owner, for as long as the
   downstream kept failing.
5. **Unreported attempts are counted durably.** Before each dispatch
   attempt the driver adds one to the row's `attempts` column and yields
   one macrotask so the write starts; when the attempt ends in any way the
   driver sees (a result, an application error, a platform failure) it
   takes the one off again. A started write survives a CPU-limit kill or
   `ctx.abort()` that follows; `storage.sync()` would also work but costs
   about 38 ms per dispatch. So the column counts only attempts that took
   their isolate down (CPU limit, the 15-minute alarm wall-time limit, a
   reset), and `context.attempt` is that count plus this invocation's
   attempt. When a job starts with `max(maxAttempts, 3)` of them, an owner
   with `onJobError` gets a `JobAttemptsExhaustedError` and decides the
   outcome; an owner without one keeps its job (it may be the owner's only
   wake), and each further attempt first moves the job out by 30 s,
   doubling to an hour. The floor of 3 is for deploys: a reset mid-attempt
   also goes unreported, and a one-attempt job must survive one. A push or
   a non-final outcome (`rescheduleAt`, `"yield"`) starts the count at
   zero. Retries within one invocation stay bounded by `maxAttempts`.
   Without this, a job that exceeded the CPU limit ran again every 30 s
   forever with `attempt: 1` (measured on a deployed Worker, 22 Nov 2026).
   An owner whose first due job has such attempts goes last in the scan,
   its own order kept: every other owner's due job runs before the suspect
   is tried again, so a job that keeps resetting the isolate (a memory-limit
   reset takes every job in flight with it) no longer holds other owners
   back until it is given up.
6. **A job whose owner is not installed is kept.** The owner may come back
   (a rollback, a capability installed conditionally), and the job may be
   its only record of the work. The driver does not claim it and writes
   nothing to it, so its time, attempts and hold survive and its owner's
   order holds. It holds the owner back in memory for half the job's age,
   at least a minute and at most an hour, emits `job:owner_missing` once
   per owner per isolate, and runs the jobs once the owner is installed
   again. pi-durable keeps a task whose definition is missing the same way,
   and durability keeps rows of a channel nothing attached. A capability
   that is removed for good deletes its own jobs in the migration that
   removes it; until it does, each leftover wakes the object once per
   hold. Exhaustion and the hold limit emit `job:exhausted` and
   `job:hold_limit`, so a host can count crash loops.

Everything else about drive order — in particular the interleaving of
different owners' jobs within one alarm cycle — is unspecified. Owners may
not depend on cross-owner ordering; lanes, fairness, or parallel dispatch
of independent owners can arrive later without a contract change. At-least-once
delivery is the only delivery guarantee: a crash between a job's side
effects and its outcome re-runs the job, so `onJob` must be replay-safe.
