# Capability test fixtures

## Where the tests live

Tests mirror source modules (`src/<module>` ↔ `src/tests/<module>`).

## Adding a capability

Write pure domain rules as dependency-free modules and unit test them
directly (e.g. `../schedules/timing.test.ts`). Test the capability
itself with `withCapabilityHarness` — no new wiring needed. Add a dedicated
harness object here only when tests need real alarms or runtime handlers;
export it from `../worker.ts` and register it in `../wrangler.jsonc`.
