import { storedAsFacet } from "../dynamic-agents/facet-flag";
import { capabilityStore } from "../lifecycle/capability";
import { hasTable } from "../lifecycle/schema";
import type { ReleaseMigrationStep } from "../release-migration";
import { createStreamTables } from "./streams";

/**
 * The Streams step of the one migration of a previous release's storage,
 * for a host that kept its streams in the default tables on the release
 * and keeps them in instance `instanceName`'s on this version: every
 * stream and block is copied into the instance's tables as it is, so a
 * reply that was streaming at the upgrade is read where this version reads
 * it. Then the release's tables go: dropped at a root, emptied in a
 * sub-agent, which never drops a table. The release's schema key for the
 * default tables goes with them.
 *
 * Nothing is done when the release left no stream tables, or when the
 * per-chunk table of a version older than the release is still there (its
 * streams are folded as they are read, through the default tables).
 *
 * @param instanceName - The Streams instance the host uses on this version.
 */
export function moveReleaseStreams(instanceName: string): ReleaseMigrationStep {
  const from = capabilityStore("streams", undefined);
  const to = capabilityStore("streams", instanceName);
  const streams = from.table("streams");
  const blocks = from.table("stream_blocks");
  return ({ sql, kv }) => {
    if (!hasTable(sql, streams) || hasTable(sql, from.table("stream_chunks"))) {
      return;
    }
    createStreamTables((query) => sql.exec(query), {
      streams: to.table("streams"),
      blocks: to.table("stream_blocks"),
      tagIndex: to.index("streams_tag")
    });
    // A stream the instance already holds (the host moved it over, or a
    // start that ran this before) stays as it is there: neither its row nor
    // its blocks are copied over it. Blocks first, while the instance's
    // table still tells which streams are new to it.
    const hasBlocks = hasTable(sql, blocks);
    if (hasBlocks) {
      sql.exec(
        `INSERT INTO ${to.table("stream_blocks")}
          (stream_id, block, seq_from, seq_to, body, created_at, updated_at)
         SELECT stream_id, block, seq_from, seq_to, body, created_at,
           updated_at
         FROM ${blocks}
         WHERE stream_id NOT IN (SELECT stream_id FROM ${to.table("streams")})`
      );
    }
    sql.exec(
      `INSERT OR IGNORE INTO ${to.table("streams")}
        (stream_id, state, tag, metadata, error_message, chunk_count,
         created_at, updated_at, closed_at)
       SELECT stream_id, state, tag, metadata, error_message, chunk_count,
         created_at, updated_at, closed_at
       FROM ${streams} ORDER BY rowid`
    );
    // A sub-agent never drops a table: it empties the release's.
    const remove = storedAsFacet(kv)
      ? (table: string) => sql.exec(`DELETE FROM ${table}`)
      : (table: string) => sql.exec(`DROP TABLE ${table}`);
    if (hasBlocks) remove(blocks);
    remove(streams);
    kv.delete(from.key("streams_schema_version"));
  };
}
