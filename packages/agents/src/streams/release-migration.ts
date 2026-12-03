import { capabilityStore } from "../lifecycle/capability";
import { hasTable } from "../lifecycle/schema";
import type { ReleaseMigrationStep } from "../release-migration";

/**
 * The Streams step of the one migration of a previous release's storage,
 * for a host that kept its streams in the default tables on the release
 * and keeps them in instance `instanceName`'s on this version: the tables
 * take the instance's names, rows as they are, so a reply that was
 * streaming at the upgrade is read where this version reads it. The
 * release's schema key for the default tables goes with them.
 *
 * Nothing is done when the release left no stream tables, when the
 * instance already has its own, or when the per-chunk table of a version
 * older than the release is still there (its streams are folded as they
 * are read, through the default tables).
 *
 * @param instanceName - The Streams instance the host uses on this version.
 */
export function moveReleaseStreams(instanceName: string): ReleaseMigrationStep {
  const from = capabilityStore("streams", undefined);
  const to = capabilityStore("streams", instanceName);
  return ({ sql, kv }) => {
    if (
      !hasTable(sql, from.table("streams")) ||
      hasTable(sql, to.table("streams")) ||
      hasTable(sql, "cf_agents_stream_chunks")
    ) {
      return;
    }
    sql.exec(
      `ALTER TABLE ${from.table("streams")} RENAME TO ${to.table("streams")}`
    );
    // An index keeps its name through the table's rename.
    sql.exec(`DROP INDEX IF EXISTS ${from.index("streams_tag")}`);
    sql.exec(
      `CREATE INDEX IF NOT EXISTS ${to.index("streams_tag")}
       ON ${to.table("streams")}(tag, created_at)`
    );
    if (hasTable(sql, from.table("stream_blocks"))) {
      sql.exec(
        `ALTER TABLE ${from.table("stream_blocks")}
         RENAME TO ${to.table("stream_blocks")}`
      );
    }
    kv.delete(from.key("streams_schema_version"));
  };
}
