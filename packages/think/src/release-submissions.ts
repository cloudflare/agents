/**
 * The submissions table of think 0.24 in the one migration of a release's
 * storage. Its rows are moved by Think's own carrier, which needs the
 * harness and the app's hooks and so runs in the start, not here.
 */
import { removeEmptyReleaseTable } from "agents/internal";

/** The table think 0.24 kept its submissions in. */
export const RELEASED_SUBMISSIONS = "cf_think_submissions";

/** The method think 0.24 queued to run each pending submission. */
const RELEASED_SUBMISSION_CALLBACK = "_cfRunSubmission";

/**
 * @internal The step of the upgrade from think 0.24 for its submissions:
 *
 * - the queue items that release left to run its pending submissions go.
 *   They name a method this version does not have; this version's carrier
 *   runs those submissions itself. Removed here, before the queue starts,
 *   none of them is tried and logged as a callback that is not there. An
 *   alarm the release set for one of them may still fire: it finds no job
 *   due and does nothing.
 * - the release's table goes once it holds no row: the carrier deletes
 *   each row as it moves it, so that is the first start for an object
 *   that had no submission, and the start after the carry for one whose
 *   carry was cut short.
 */
export function migrateReleasedSubmissions(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  const { sql } = storage;
  let queued: boolean;
  try {
    queued =
      sql
        .exec(
          "SELECT 1 FROM cf_agents_jobs WHERE fn = ? LIMIT 1",
          RELEASED_SUBMISSION_CALLBACK
        )
        .toArray().length > 0;
  } catch {
    queued = false; // No jobs table: that release queued nothing here.
  }
  // Only when there is one: a step with nothing to move writes nothing.
  if (queued) {
    sql.exec(
      "DELETE FROM cf_agents_jobs WHERE fn = ?",
      RELEASED_SUBMISSION_CALLBACK
    );
  }
  removeEmptiedSubmissionsTable(storage);
}

/**
 * @internal Remove the release's submissions table when it is there and
 * holds no row. A root drops it; a sub-agent keeps it, empty, and writes
 * nothing.
 */
export function removeEmptiedSubmissionsTable(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  let rows: number;
  try {
    rows = storage.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${RELEASED_SUBMISSIONS}`)
      .one().n;
  } catch {
    return; // No table.
  }
  if (rows === 0) removeEmptyReleaseTable(storage, RELEASED_SUBMISSIONS);
}
