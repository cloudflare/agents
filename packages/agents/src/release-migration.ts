import { storedAsFacet } from "./dynamic-agents/facet-flag";

/**
 * The one migration of the storage a previous release left (agents 0.34,
 * with ai-chat 0.12 and think 0.24 on it): the steps that reshape its
 * tables and keys into this version's, run once, together.
 *
 * A step is synchronous and is given SQL and the key-value store: it runs
 * before any capability has started, inside one transaction with every
 * other step. A step that makes runs does so through Tasks' synchronous
 * import, which its owner closes over; the step that reshapes Tasks' own
 * table runs before every step that does. A reset in the middle, or a step that throws, leaves
 * the storage as the release left it, and the next start runs them all
 * again. Each step begins by asking whether what it reshapes is still
 * there, so a start that runs them again finds nothing to do.
 */
export type ReleaseMigrationStep = (storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}) => void;

/**
 * Run `steps` in one transaction: all of them, or none.
 *
 * @param storage - The object's storage.
 * @param steps - The Agent's steps, then its subclass's.
 */
export function migrateReleaseStorage(
  storage: DurableObjectStorage,
  steps: readonly ReleaseMigrationStep[]
): void {
  if (steps.length === 0) return;
  const given = { sql: storage.sql, kv: storage.kv };
  storage.transactionSync(() => {
    for (const step of steps) {
      // A step that returned a promise would go on after the transaction:
      // what it wrote later could not be undone with the rest.
      const returned: unknown = step(given);
      if (
        typeof (returned as { then?: unknown } | undefined)?.then === "function"
      ) {
        throw new Error("A release migration step must be synchronous");
      }
    }
  });
}

/**
 * Whether a facet (a sub-agent) drops a table of the release in its
 * migration, as a root does. OFF: a sub-agent only empties it. Measured
 * on a deployment: a nested sub-agent that dropped the release's fiber
 * tables at its first start after the upgrade, inside the migration's
 * transaction or after it, had that start answered 'Internal error in
 * Durable Object storage caused object to be reset' (10 of 10 trees with
 * fibers at the root and in the sub-agent and the root aborted before the
 * upgrade); with the tables left in place, emptied, it never was.
 */
// PROBE HEAD (not for merge): a sub-agent DROPS, later in its start.
const FACET_DROPS_RELEASE_TABLES = true;

/**
 * Remove a table of the release once a step has moved its rows: dropped,
 * or only emptied in a facet when {@link FACET_DROPS_RELEASE_TABLES} is
 * off.
 *
 * @param storage - What the step was given.
 * @param table - The release's table: a name the step wrote, not input.
 */
export function removeReleaseTable(
  storage: { readonly sql: SqlStorage; readonly kv: SyncKvStorage },
  table: string
): void {
  if (FACET_DROPS_RELEASE_TABLES || !storedAsFacet(storage.kv)) {
    storage.sql.exec(`DROP TABLE ${table}`);
    return;
  }
  storage.sql.exec(`DELETE FROM ${table}`);
}
