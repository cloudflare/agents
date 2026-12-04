import { storedAsFacet } from "../dynamic-agents/facet-flag";
import type { ReleaseMigrationStep } from "../release-migration";
import { SqlError } from "../sql-error";
import { SessionsCore } from "./core";
import type { SqlParam } from "./io";

/**
 * The Sessions step of the one migration of a previous release's storage:
 * the release's compactions table is rebuilt keyed by where an overlay
 * ends, and every overlay gets the row the visible path continues at.
 *
 * Nothing else of Sessions differs from an object born on this version: the
 * release's message table has this version's columns, and the index by
 * `seq` is made by the first read of a long session, as it is for any
 * object.
 *
 * A sub-agent, an object with no session tables, and one whose table is
 * already rebuilt are left as they are.
 */
export const migrateReleaseSessions: ReleaseMigrationStep = ({ sql, kv }) => {
  // A sub-agent's table is rebuilt by Sessions' own start, as before: a
  // rebuild is not this step's to do there.
  if (storedAsFacet(kv)) return;
  const exec = (query: string, params: SqlParam[]) => {
    try {
      return sql.exec(query, ...params);
    } catch (cause) {
      throw new SqlError(query, cause);
    }
  };
  new SessionsCore(
    {},
    {
      // SAFETY: Sessions queries select from its own schema; T describes
      // the projected columns of the accompanying query text.
      sql: <T>(query: string, params: SqlParam[]) =>
        [...exec(query, params)] as T[],
      sqlWrite: (query, params) => exec(query, params).rowsWritten,
      // The migration's one transaction is open around every step.
      transaction: (fn) => fn(),
      // Overlays that cannot be continued are counted by Sessions' own
      // start, which follows.
      emit: () => {}
    }
  ).migrateReleaseStorage();
};
