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
