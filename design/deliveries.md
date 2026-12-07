# Deliveries

Status: internal (`agents/internal`, `@internal`). Not exported to apps.

A delivery is a value sent somewhere outside the object (a workflow, a messaging platform, another agent), tried again with backoff until the receiver acknowledges it. It is a Tasks run. The module (`packages/agents/src/internal/delivery.ts`) owns no table, key or job: the run's row, two keys in its checkpoint and Tasks' wake job are the only state.

## Guarantees

- **At least once.** An attempt that failed may still have arrived; the receiver must tolerate a repeat (a workflow event for a step that already resumed is ignored).

## What was not built

- Replacing a delivery's value while it is open (latest value per key): no call site replaces; each key is sent once.
- Keeping failed deliveries for inspection: the released code kept none.
