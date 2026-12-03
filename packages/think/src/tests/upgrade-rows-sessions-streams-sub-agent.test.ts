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
 * A sub-agent's migration never drops, renames or rebuilds a table: it
 * copies what must move and empties the release's tables. So a release row
 * must be held exactly once across every table (a copy left in the table
 * it was copied from is a second copy), where the sub-agent reads it.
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

    const upgraded = async () => {
      const name = `rows-sub-agent-${crypto.randomUUID()}`;
      const extras = JSON.parse(
        await (
          await parent(name)
        ).inSubAgentForTest(CHILD, "seedReleasedRowsInSubAgentForTest")
      ) as { compacted: string[]; chunked: { id: string; content: string } };
      // The parent's isolate ends, and its sub-agent's with it; the next
      // call to the sub-agent is its first start on this version.
      await (await parent(name)).endIsolateForTest().catch(() => {});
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
      expect(history[1]).toEqual(JSON.parse(chunked.content));
    });

    it("knows where the release's compaction resumes after the first start", async () => {
      const { rows } = await upgraded();
      const overlay = rows.cf_agents_session_compactions.find(
        (row) => row.id === EXTRA_COMPACTION_ID
      );
      expect(overlay?.resume_id).toBe("");
    });

    it("writes nothing to Sessions or Streams at a second start", async () => {
      const { name, rows: before } = await upgraded();
      await (await parent(name)).endIsolateForTest().catch(() => {});
      expect(await settled(name)).toEqual(before);
    });
  }
);
