/**
 * The recovery progress an earlier release counted for a chat, moved into
 * the Streams counters as a step of the release-storage migration.
 */
import {
  removeEmptyReleaseTable,
  removeReleaseTable
} from "../release-migration";
import {
  CHAT_LEGACY_COUNTER,
  CHAT_RETIRED_COUNTER
} from "./legacy-chat-streams";

/** The table an earlier release kept a chat's recovery progress in. */
const RELEASED_CHAT_PROGRESS = "cf_agents_chat_progress";
/** The counters of the Streams instance a chat's replies are kept in. */
const CHAT_STREAM_COUNTERS = "cf_agents_stream_counters";

/**
 * @internal The step of the upgrade that adds the retired total an earlier
 * release kept in its own table (`cf_agents_chat_progress`) to the chat's
 * Streams counters, and removes the table. The row is counted once: it is
 * gone when the step ends.
 */
export function migrateReleasedChatProgress(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  const { sql } = storage;
  let row: { retired: number; legacy: number } | undefined;
  try {
    [row] = sql
      .exec<{
        retired: number;
        legacy: number;
      }>(
        `SELECT retired, legacy FROM ${RELEASED_CHAT_PROGRESS} WHERE key = 'chat'`
      )
      .toArray();
  } catch {
    return; // No table: that release kept nothing here.
  }
  // Nothing to move: a root drops the empty table, a sub-agent writes
  // nothing.
  if (!row) {
    if (rowsIn(sql, RELEASED_CHAT_PROGRESS) === 0) {
      removeEmptyReleaseTable(storage, RELEASED_CHAT_PROGRESS);
    } else {
      removeReleaseTable(storage, RELEASED_CHAT_PROGRESS);
    }
    return;
  }
  if (row.retired > 0 || row.legacy > 0) {
    // The statement Streams makes its counters table with.
    sql.exec(`CREATE TABLE IF NOT EXISTS ${CHAT_STREAM_COUNTERS} (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    ) WITHOUT ROWID`);
    if (row.retired > 0) {
      sql.exec(
        `INSERT INTO ${CHAT_STREAM_COUNTERS} (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = value + excluded.value`,
        CHAT_RETIRED_COUNTER,
        row.retired
      );
    }
    if (row.legacy > 0) {
      sql.exec(
        `INSERT INTO ${CHAT_STREAM_COUNTERS} (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
        CHAT_LEGACY_COUNTER,
        row.legacy
      );
    }
  }
  removeReleaseTable(storage, RELEASED_CHAT_PROGRESS);
}

/** How many rows `table` holds. */
function rowsIn(sql: SqlStorage, table: string): number {
  return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
}
