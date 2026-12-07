# Tasks: the durable-run engine

## Statuses

`pending | running | completed | error | aborted`. A run that ran and now sleeps or backs off is `pending` with `wait_reason` and `next_at`; there is no separate `waiting` status. Schema 2 renamed the stored values (`failed` to `error`, `cancelled` to `aborted`, `waiting` to `pending`) and the column (`state` to `status`) in one transaction. The runs are in `cf_agents_task_runs` (the same with an instance's suffix), the name agents 0.34 used. 0.34's table has a `state` column with a CHECK of its own words and a UNIQUE on its key column, which no `ALTER` removes, so the upgrade rebuilds it once: a table of this version's shape is created, every row is copied in with the words mapped (`waiting` to `pending`, `failed` to `error`, `cancelled` to `aborted`), 0.34's table is dropped and the new one takes its name. An Agent does this in its one migration of the release's storage, before any capability starts; a host that is not an Agent does it at Tasks' start. The steps table is the same in both versions and is left as it is. Rolling back to 0.34 afterwards is not supported.

## `local` (internal)

`options.local` is handed to the first attempt as `step.local` when that attempt runs in the caller's invocation. It is never stored. An attempt after a reset sees `undefined`, so a definition decides "live or recover" on `step.local`, never on the attempt number.

## The checkpoint (internal)

`step.checkpoint.get(key)` and `step.checkpoint.set(key, value)` keep JSON state the next attempt reads. The entries are one JSON object in the run row's `checkpoint` column. A write is one synchronous `UPDATE` of that row (`json_set`), fenced on the attempt's generation: once a newer attempt claimed the run, the write does nothing. A read costs no statement: the attempt parses the column once from the row its claim read (only that attempt writes the column until it ends, every write being fenced) and keeps each entry as JSON in memory, updated by its own writes. The terminal update clears the column in the same statement, unless the definition is registered with `keepCheckpoint: true` (managed fibers are inspected with their last snapshot); then it stays until the run is deleted. Host code reads an entry with `checkpointOf(runId, key)`. One column instead of a table of its own: a set and a settle write one row less each, at the price of sharing the run row's size limit with its metadata and result (a chat turn's snapshot and a fiber's stash are small). Schema 4 moved schema 2–3's `cf_agents_task_checkpoint` rows into the column and dropped the table.

Two ways to record progress, and no third:

- `step.do(name, fn)` is for work that must not repeat: its result is journaled and returned on replay.
- `step.checkpoint.set(key, value)` is for state a later attempt reads: the last value wins.

## Framework definitions: reports, attempt cap, settlements (internal)

- `settle(runId, outcome, { checkpoint })` ends a run no attempt runs in this isolate (parked, or left `running` by a reset) with a settlement or a completing value, writing `checkpoint` entries under the same fence; a racing second settle gets `false`. This is the one way to settle from outside: fibers (`resolveFiber`) and approvals use it. Settled with `retry(at)`, the run is not ended but waits again, with the checkpoint written: the way a parked run is given what it waited for and run again (held deliveries use it).
