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
 * What the release's Sessions and Streams tables HOLD across the upgrade
 * (the migration's units M8 and M9). The storage is a think@0.24.0 root's,
 * as the release wrote it, with work open (a reply streaming, a request and
 * a submission queued behind it, a parked pause), plus a compaction over
 * the first exchange and a message stored in continuation chunks.
 *
 * `upgrade-storage-shape.test.ts` says what the storage is made of; these
 * say that nothing the release stored is lost or changes its meaning, that
 * a second start writes nothing, and that an object born here is left
 * alone.
 */
describe("Think upgraded over a release's Sessions and Streams rows", () => {
  // A reset stub stays broken: each call takes a new one.
  const agent = (name: string) => getAgentByName(env.ThinkActionsAgent, name);
  type Rows = Record<string, Record<string, unknown>[]>;
  const held = async (name: string) =>
    JSON.parse(await (await agent(name)).heldRowsForTest()) as Rows;
  // Rows, once the work the object continues has stopped writing them.
  const settled = (name: string) =>
    settledRows(() => held(name), {
      busy: async () => (await agent(name)).workIsWaitingForTest()
    });

  const upgraded = async () => {
    const name = `rows-upgraded-${crypto.randomUUID()}`;
    const extras = await (await agent(name)).seedReleasedRowsForTest();
    // The isolate ends, as a deploy ends it; then the work the upgrade
    // continues (the cut reply, the queued request) runs to its end.
    await (await agent(name)).endIsolateForTest().catch(() => {});
    await settled(name);
    return { name, ...extras };
  };
  const released = withSessionsExtras(releasedThinkStorage as ReleaseDump).dump;
  // The reply that was streaming at the upgrade is continued and ended by
  // this version: its stream row's state moves on, and its block is stored
  // again (its times). What the stream HOLDS (the block's body and the
  // chunks it covers) is compared.
  const OPEN_STREAM_MOVES = [
    "cf_agents_streams.state",
    // Once Think reads the release's stream (M9), it records how the cut
    // reply's stream ended.
    "cf_agents_streams.metadata",
    "cf_agents_streams.chunk_count",
    "cf_agents_streams.error_message",
    "cf_agents_streams.updated_at",
    "cf_agents_streams.closed_at",
    "cf_agents_stream_blocks.created_at",
    "cf_agents_stream_blocks.updated_at"
  ];

  it("keeps every message, chunk, compaction, block and stream row the release left", async () => {
    const { name } = await upgraded();
    const rows = await settled(name);
    expect(releaseRowsNotKept(released, rows, OPEN_STREAM_MOVES)).toEqual([]);
    // And each block where its stream is read from.
    expect(blocksNotBesideTheirStream(rows)).toEqual([]);
  });

  it("reads the release's compaction and its chunked message as the release wrote them", async () => {
    const { name, compacted, chunked } = await upgraded();
    const history = JSON.parse(
      await (await agent(name)).historyForTest()
    ) as Array<{ id: string }>;
    const ids = history.map((message) => message.id);
    // The compacted messages are read as their summary, once, first.
    for (const id of compacted) expect(ids).not.toContain(id);
    expect(JSON.stringify(history[0])).toContain(EXTRA_SUMMARY);
    expect(
      history.filter((message) =>
        JSON.stringify(message).includes(EXTRA_SUMMARY)
      )
    ).toHaveLength(1);
    // The chunked message is read whole, right after the summary.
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

  it("knows where each release compaction resumes after the first start", async () => {
    const { name } = await upgraded();
    const rows = await held(name);
    const overlay = rows.cf_agents_session_compactions.find(
      (row) => row.id === EXTRA_COMPACTION_ID
    );
    // The overlay starts at the first message: the walk resumes at nothing.
    expect(overlay).toBeDefined();
    expect(overlay).toHaveProperty("resume_id");
    expect(
      rows.cf_agents_session_compactions.filter((row) => row.resume_id === null)
    ).toEqual([]);
  });

  it("writes nothing to Sessions or Streams at a second start", async () => {
    const { name } = await upgraded();
    const before = await settled(name);
    await (await agent(name)).endIsolateForTest().catch(() => {});
    expect(await settled(name)).toEqual(before);
  });

  it("leaves an object born on this version as it is at a start", async () => {
    const name = `rows-born-here-${crypto.randomUUID()}`;
    // It has a transcript and a finished stream of its own to leave alone.
    await (await agent(name)).say("hello");
    const before = await settled(name);
    expect(before.cf_agents_session_messages.length).toBeGreaterThan(0);
    await (await agent(name)).endIsolateForTest().catch(() => {});
    expect(await settled(name)).toEqual(before);
  });
});
