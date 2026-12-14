/**
 * A session's stored value, written from a step of the release-storage
 * migration: with `sql` only, before any Sessions instance has started.
 */
import { DEFAULT_SESSION_TABLES } from "./core";

/**
 * @internal Keep `value` under `key` for `sessionId` of the default
 * Sessions instance, unless a value is there already. The table is made
 * when it is not there (the statement Sessions' own start runs).
 *
 * @returns False when a value was there and is left as it is.
 */
export function setSessionConfig(
  sql: SqlStorage,
  sessionId: string,
  key: string,
  value: string
): boolean {
  const table = DEFAULT_SESSION_TABLES.config;
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${table} (
        session_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (session_id, key)
      ) WITHOUT ROWID`
  );
  return (
    sql.exec(
      `INSERT INTO ${table} (session_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (session_id, key) DO NOTHING`,
      sessionId,
      key,
      value
    ).rowsWritten > 0
  );
}
