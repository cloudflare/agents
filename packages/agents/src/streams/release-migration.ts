import { storedAsFacet } from "../dynamic-agents/facet-flag";
import { capabilityStore } from "../lifecycle/capability";
import { hasTable } from "../lifecycle/schema";
import type { ReleaseMigrationStep } from "../release-migration";
import { createStreamTables } from "./streams";

/**
 * The Streams step of the one migration of a previous release's storage,
 * for a host that kept its streams in the default tables on the release
 * and keeps them in instance `instanceName`'s on this version: every
 * stream that has ended is copied into the instance's tables with its
 * blocks, as it is, and removed from the release's. A stream that was
 * still streaming at the upgrade stays in the release's tables: the host
 * takes it over when it continues that reply, exactly as before. Once the
 * release's tables hold no stream they are dropped, and the release's
 * schema key for them with them ({@link dropEmptyReleaseStreams}).
 *
 * Nothing is done when the release left no stream tables, or when the
 * per-chunk table of a version older than the release is still there (its
 * streams are folded as they are read, through the default tables). A host
 * does not run this in a sub-agent.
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
    // The streams that have ended. One still streaming stays where it is:
    // the host takes it over when it continues that reply, as before.
    const settled = `SELECT stream_id FROM ${streams} WHERE state <> 'streaming'`;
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
         WHERE stream_id IN (${settled})
           AND stream_id NOT IN (SELECT stream_id FROM ${to.table("streams")})`
      );
    }
    sql.exec(
      `INSERT OR IGNORE INTO ${to.table("streams")}
        (stream_id, state, tag, metadata, error_message, chunk_count,
         created_at, updated_at, closed_at)
       SELECT stream_id, state, tag, metadata, error_message, chunk_count,
         created_at, updated_at, closed_at
       FROM ${streams} WHERE state <> 'streaming' ORDER BY rowid`
    );
    if (hasBlocks) {
      sql.exec(
        `DELETE FROM ${blocks}
         WHERE stream_id IN (${settled})`
      );
    }
    sql.exec(`DELETE FROM ${streams} WHERE state <> 'streaming'`);
    dropEmptyReleaseStreams({ sql, kv });
  };
}

/**
 * @internal Drop the release's default stream tables, and its schema key
 * for them, once they hold no stream: after the step above when no reply
 * was streaming at the upgrade, else after the host has taken the last
 * such reply's stream. Never in a sub-agent, and not while the per-chunk
 * table of a version older than the release is there.
 */
export function dropEmptyReleaseStreams(storage: {
  readonly sql: SqlStorage;
  readonly kv: SyncKvStorage;
}): void {
  const { sql, kv } = storage;
  const from = capabilityStore("streams", undefined);
  const streams = from.table("streams");
  if (
    storedAsFacet(kv) ||
    !hasTable(sql, streams) ||
    hasTable(sql, from.table("stream_chunks")) ||
    [...sql.exec(`SELECT 1 FROM ${streams} LIMIT 1`)].length > 0
  ) {
    return;
  }
  const blocks = from.table("stream_blocks");
  if (hasTable(sql, blocks)) sql.exec(`DROP TABLE ${blocks}`);
  sql.exec(`DROP TABLE ${streams}`);
  kv.delete(from.key("streams_schema_version"));
}
