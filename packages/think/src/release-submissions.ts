/**
 * The submissions table of think 0.24 in the one migration of a release's
 * storage. Its rows are moved by Think's own carrier, which needs the
 * harness and the app's hooks and so runs in the start, not here.
 */
import { removeReleaseTable } from "agents/internal";

/** The table think 0.24 kept its submissions in. */
export const RELEASED_SUBMISSIONS = "cf_think_submissions";

/**
 * @internal The step of the upgrade from think 0.24 for its submissions:
 * the release's table goes once it holds no row. The carrier deletes each
 * row as it moves it, so that is the first start for an object that had
 * no submission, and the start after the carry for one whose carry was cut
 * short. (What the release queued to run its submissions is taken by
 * `Think._cfRunSubmission`, which does nothing.)
 */
export function migrateReleasedSubmissions(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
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
  if (rows === 0) removeReleaseTable(storage, RELEASED_SUBMISSIONS);
}
