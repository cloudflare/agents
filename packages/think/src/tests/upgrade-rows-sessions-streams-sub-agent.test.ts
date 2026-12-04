import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import {
  blocksNotBesideTheirStream,
  EXTRA_COMPACTION_ID,
  EXTRA_SUMMARY,
  releaseRowsNotKept,
  settledRows,
  withSessionsExtras
} from "../../../agents/src/tests/helpers/release-rows";
import type { ReleaseDump } from "../../../agents/src/tests/helpers/release-storage";
import releasedThinkStorage from "../../../agents/src/tests/helpers/release-dumps/think.json";

/**
 * `upgrade-rows-sessions-streams.test.ts` for a Think that is a SUB-AGENT:
 * the same release rows (a think@0.24.0 object's, with a reply streaming, a
 * compaction and a chunked message), in a sub-agent of an agent born here.
 *
 * However a sub-agent's storage is migrated (how is not settled when this
 * was written), a release row must be held exactly once across every
 * table, where the sub-agent reads it: a row copied to another table and
 * left in the one it came from is a second copy.
 */
describe(
  "a Think sub-agent upgraded over a release's Sessions and Streams rows",
  {
    // A settle is at least two seconds of equal reads.
    timeout: 30_000
  },
  () => {
    type Rows = Record<string, Record<string, unknown>[]>;
    // A reset stub stays broken: each call takes a new one.
    const parent = (name: string) =>
      getAgentByName(env.ThinkActionsAgent, name);
    const CHILD = "upgraded-child";
    const held = async (name: string) =>
      JSON.parse(
        await (await parent(name)).inSubAgentForTest(CHILD, "heldRowsForTest")
      ) as Rows;
    const settled = (name: string) => settledRows(() => held(name));
    const instance = async (name: string) =>
      (await parent(name)).inSubAgentForTest(CHILD, "instanceIdForTest");
    /** Ends the parent's isolate and says the sub-agent started again. */
    const restart = async (name: string) => {
      const before = await instance(name);
      // The call's own answer is the broken stub: what counts is that
      // another instance of the sub-agent answers afterwards.
      await (await parent(name)).endIsolateForTest().catch(() => {});
      expect(await instance(name)).not.toBe(before);
    };

    const upgraded = async () => {
      const name = `rows-sub-agent-${crypto.randomUUID()}`;
      const extras = JSON.parse(
        await (
          await parent(name)
        ).inSubAgentForTest(CHILD, "seedReleasedRowsInSubAgentForTest")
      ) as {
        compacted: string[];
        chunked: { id: string; content: string };
        storedAsFacet: boolean;
      };
      // The seeded storage still says it is a sub-agent's (read in the
      // call that seeded it, before anything could restore the flag): its
      // next start is a sub-agent's start, not a root's.
      expect(extras.storedAsFacet).toBe(true);
      // The parent's isolate ends, and its sub-agent's with it; the next
      // call to the sub-agent is its first start on this version.
      await restart(name);
      const rows = await settled(name);
      return { name, rows, ...extras };
    };
    const released = withSessionsExtras(
      releasedThinkStorage as ReleaseDump
    ).dump;
    // Where Think reads from: the default tables and its harness's instance.
    const READ_FROM = (table: string) =>
      !table.includes("__") || table.endsWith("__c_think_2dharness");
    // As for a root: the reply that was streaming is continued and ended
    // by this version, which moves its stream's state and stores its block
    // again.
    const OPEN_STREAM_MOVES = [
      "cf_agents_streams.state",
      "cf_agents_streams.metadata",
      "cf_agents_streams.chunk_count",
      "cf_agents_streams.error_message",
      "cf_agents_streams.updated_at",
      "cf_agents_streams.closed_at",
      "cf_agents_stream_blocks.created_at",
      "cf_agents_stream_blocks.updated_at"
    ];

    it("keeps every row the release left, once, where the sub-agent reads it", async () => {
      const { rows } = await upgraded();
      expect(
        releaseRowsNotKept(released, rows, OPEN_STREAM_MOVES, READ_FROM)
      ).toEqual([]);
      expect(blocksNotBesideTheirStream(rows)).toEqual([]);
    });

    it("reads the release's compaction and its chunked message as the release wrote them", async () => {
      const { name, compacted, chunked } = await upgraded();
      const history = JSON.parse(
        await (await parent(name)).inSubAgentForTest(CHILD, "historyForTest")
      ) as Array<{ id: string }>;
      const ids = history.map((message) => message.id);
      for (const id of compacted) expect(ids).not.toContain(id);
      expect(JSON.stringify(history[0])).toContain(EXTRA_SUMMARY);
      expect(
        history.filter((message) =>
          JSON.stringify(message).includes(EXTRA_SUMMARY)
        )
      ).toHaveLength(1);
      expect(history[1]).toEqual(JSON.parse(chunked.content));
      // Every later message of the release's transcript follows, in order.
      const after = (
        released.tables.cf_agents_session_messages.rows as Array<{
          id: string;
          seq: number;
        }>
      )
        .sort((a, b) => a.seq - b.seq)
        .map((row) => row.id)
        .filter((id) => !compacted.includes(id));
      expect(ids.filter((id) => after.includes(id))).toEqual(after);
    });

    it("knows where the release's compaction resumes after the first start", async () => {
      const { rows } = await upgraded();
      // Wherever the sub-agent keeps its compactions.
      const overlays = Object.entries(rows)
        .filter(
          ([table]) =>
            table.startsWith("cf_agents_session_compactions") &&
            READ_FROM(table)
        )
        .flatMap(([, held]) => held)
        .filter((row) => row.id === EXTRA_COMPACTION_ID);
      expect(overlays).toHaveLength(1);
      expect(overlays[0].resume_id).toBe("");
    });

    it("gives the release's compactions table its new column in place: the table is not dropped, renamed or made again", async () => {
      const { name } = await upgraded();
      const tables = JSON.parse(
        await (
          await parent(name)
        ).inSubAgentForTest(CHILD, "compactionsTablesForTest")
      ) as Array<{ name: string; sql: string }>;
      // The default instance's table: one, under its name, still made by
      // the release's statement (its key), with the column added.
      const own = tables.filter((table) => !table.name.includes("__"));
      expect(own.map((table) => table.name)).toEqual([
        "cf_agents_session_compactions"
      ]);
      expect(own[0].sql).toContain("PRIMARY KEY (session_id, id)");
      expect(own[0].sql).toMatch(/resume_id/);
    });

    it("writes nothing to Sessions or Streams at a second start", async () => {
      const { name, rows: before } = await upgraded();
      await restart(name);
      expect(await settled(name)).toEqual(before);
    });
  }
);
