/**
 * The recovery progress an earlier release counted for a chat, removed as
 * a step of the release-storage migration.
 */
import {
  removeEmptyReleaseTable,
  removeReleaseTable
} from "../release-migration";
import { CHAT_RECOVERY_PROGRESS_KEY } from "./recovery-incident";

/** The table an earlier release kept a chat's recovery progress in. */
const RELEASED_CHAT_PROGRESS = "cf_agents_chat_progress";

/**
 * @internal The step of the upgrade that removes what an earlier release
 * kept of a chat's recovery progress: its table (`cf_agents_chat_progress`)
 * and the counter it mirrored into the key-value store. Nothing of it is
 * carried: this version measures a recovering turn's progress by what that
 * turn streams, and reads neither.
 *
 * A root drops the table. A sub-agent deletes its row and keeps the empty
 * table; with no row and no key it issues no statement that writes.
 */
export function migrateReleasedChatProgress(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  const { sql, kv } = storage;
  if (kv.get(CHAT_RECOVERY_PROGRESS_KEY) !== undefined) {
    kv.delete(CHAT_RECOVERY_PROGRESS_KEY);
  }
  let rows: number;
  try {
    rows = sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${RELEASED_CHAT_PROGRESS}`
      )
      .one().n;
  } catch {
    return; // No table: that release kept nothing here.
  }
  if (rows === 0) removeEmptyReleaseTable(storage, RELEASED_CHAT_PROGRESS);
  else removeReleaseTable(storage, RELEASED_CHAT_PROGRESS);
}
