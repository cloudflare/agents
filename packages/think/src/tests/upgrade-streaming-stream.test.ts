import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import { settledRows } from "../../../agents/src/tests/helpers/release-rows";

/**
 * A reply the release was STREAMING when the upgrade cut it. Its stream is
 * in the release's default tables, still `streaming`. This version takes
 * the stream over when it continues that reply, and only then: nothing of
 * its start ends the stream as an aborted one first.
 */
describe("Think upgraded while a reply streamed", { timeout: 60_000 }, () => {
  // A reset stub stays broken: each call takes a new one.
  const agent = (name: string) => getAgentByName(env.ThinkActionsAgent, name);
  type Rows = Record<string, Record<string, unknown>[]>;
  const held = async (name: string) =>
    JSON.parse(await (await agent(name)).heldRowsForTest()) as Rows;

  it("continues the reply once, ends its stream as completed, and drops the release's stream tables", async () => {
    const name = `streaming-upgraded-${crypto.randomUUID()}`;
    await (await agent(name)).seedReleasedRowsForTest();
    const before = await held(name);
    const [released] = before.cf_agents_streams.filter(
      (row) => row.state === "streaming"
    );
    expect(released).toBeDefined();
    // The isolate ends, as a deploy ends it; then the work the upgrade
    // continues runs to its end.
    await (await agent(name)).endIsolateForTest().catch(() => {});
    const rows = await settledRows(() => held(name), {
      busy: async () => (await agent(name)).workIsWaitingForTest()
    });

    // The stream is the harness's now, ended as a reply that completed:
    // what the release recorded about it, and no interrupted outcome.
    const [stream] = (rows.cf_agents_streams__c_think_2dharness ?? []).filter(
      (row) => row.stream_id === released.stream_id
    );
    expect(stream?.state).toBe("completed");
    expect(JSON.parse(String(stream?.metadata))).toEqual(
      JSON.parse(String(released.metadata))
    );
    // The release's default stream tables are gone with their last stream.
    expect(Object.keys(rows)).not.toContain("cf_agents_streams");
    expect(Object.keys(rows)).not.toContain("cf_agents_stream_blocks");

    // The reply is stored once: what the release streamed, continued.
    const history = JSON.parse(
      await (await agent(name)).historyForTest()
    ) as Array<{ role: string; parts: Array<{ type: string; text?: string }> }>;
    const continued = history.filter(
      (message) =>
        message.role === "assistant" &&
        message.parts.some((part) => part.text?.startsWith(" continued with"))
    );
    expect(continued).toHaveLength(1);
    // The same message holds what the release had streamed before the cut.
    expect(
      continued[0].parts.some((part) => part.text?.startsWith("w1 w2"))
    ).toBe(true);
  });
});
