import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AGENT_TOOL_CONNECT_REPLAY_CHUNKS } from "../agent-tool-parent";
import { getAgentByName } from "../index";

const parent = (name: string) =>
  getAgentByName(
    env.TestAgentToolReplayAgent,
    `${name}-${crypto.randomUUID()}`
  );

const chunks = (kinds: Record<string, number> | undefined) => kinds?.chunk ?? 0;

describe("what a connecting tab is sent of agent-tool runs that are over", () => {
  it("is bounded for the connect: the newest runs whole, an older one that does not fit as its start and end only", async () => {
    const agent = await parent("connect-budget");
    // Three runs of 4,000 chunks: the budget holds two of them.
    const sent = await agent.replayAfterRunsForTest([4_000, 4_000, 4_000]);
    expect([
      chunks(sent["run-0"]),
      chunks(sent["run-1"]),
      chunks(sent["run-2"])
    ]).toEqual([0, 4_000, 4_000]);
    // The run that did not fit is still told: it started and how it ended.
    expect(sent["run-0"]).toEqual({ started: 1, finished: 1 });
    expect(sent["run-2"]).toMatchObject({ started: 1, finished: 1 });
  }, 60_000);

  it("holds two long replies of a chat child, whole", async () => {
    const agent = await parent("connect-budget-two-replies");
    // One long reply of a chat child was measured at about 4,600 chunks.
    const sent = await agent.replayAfterRunsForTest([4_600, 4_600]);
    expect([chunks(sent["run-0"]), chunks(sent["run-1"])]).toEqual([
      4_600, 4_600
    ]);
  }, 60_000);

  it("sends a run larger than the whole budget as its start and end, not a part of its text", async () => {
    const agent = await parent("connect-budget-one");
    const sent = await agent.replayAfterRunsForTest([
      AGENT_TOOL_CONNECT_REPLAY_CHUNKS + 1,
      10
    ]);
    expect(sent["run-0"]).toEqual({ started: 1, finished: 1 });
    expect(chunks(sent["run-1"])).toBe(10);
  }, 60_000);

  it("stops asking children once three runs did not fit: an older run is told by its start and end", async () => {
    const agent = await parent("connect-budget-misses");
    const over = AGENT_TOOL_CONNECT_REPLAY_CHUNKS + 1;
    // Newest first: three runs too long for the budget, then a short one
    // that would fit. Its child is not asked.
    const sent = await agent.replayAfterRunsForTest([10, over, over, over]);
    expect(sent["run-0"]).toEqual({ started: 1, finished: 1 });
    // Two misses leave the third run asked: a short run there is sent.
    const other = await parent("connect-budget-two-misses");
    const two = await other.replayAfterRunsForTest([10, over, over]);
    expect(chunks(two["run-0"])).toBe(10);
  }, 90_000);

  it("sends a run that is still running in full, beside the budget", async () => {
    const agent = await parent("connect-budget-running");
    const sent = await agent.replayAfterRunsForTest(
      [AGENT_TOOL_CONNECT_REPLAY_CHUNKS],
      AGENT_TOOL_CONNECT_REPLAY_CHUNKS + 500
    );
    expect(chunks(sent["run-live"])).toBe(
      AGENT_TOOL_CONNECT_REPLAY_CHUNKS + 500
    );
    expect(sent["run-live"].finished).toBeUndefined();
    // And it took nothing from the budget of the runs that are over.
    expect(chunks(sent["run-0"])).toBe(AGENT_TOOL_CONNECT_REPLAY_CHUNKS);
  }, 60_000);

  it("comes after the app's onConnect, so the handshake does not wait for it", async () => {
    const name = `connect-order-${crypto.randomUUID()}`;
    const agent = await getAgentByName(env.TestAgentToolReplayAgent, name);
    await agent.replayAfterRunsForTest([50]);
    const response = await exports.default.fetch(
      `http://example.com/agents/test-agent-tool-replay-agent/${name}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket as WebSocket;
    const types: string[] = [];
    const done = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type: string;
          event?: { kind: string };
        };
        if (
          frame.type !== "test-on-connect" &&
          frame.type !== "agent-tool-event"
        ) {
          return;
        }
        types.push(frame.type);
        if (frame.event?.kind === "finished") resolve();
      });
    });
    ws.accept();
    await done;
    ws.close();
    expect(types[0]).toBe("test-on-connect");
    expect(types.filter((type) => type === "agent-tool-event")).toHaveLength(
      52
    );
  });
});

describe("a detached run that asks for its end only", () => {
  it("is accepted, and a tab is not sent its chunks", async () => {
    const agent = await parent("detached-terminal");
    const started = await agent.detachedTerminalOnlyForTest("run-quiet", [
      JSON.stringify({ type: "text-start", id: "t" }),
      JSON.stringify({ type: "text-delta", id: "t", delta: "done" })
    ]);
    expect(started).toEqual({ status: "running" });
    // Its child is told too, so a chat child keeps the reply's chunks from
    // its own tabs as it does for an awaited run.
    expect(await agent.childStartDeliveryForTest("run-quiet")).toBe("terminal");
    await agent.checkDetachedForTest("run-quiet");
    expect((await agent.replayKindsForTest())["run-quiet"]).toEqual({
      started: 1,
      finished: 1
    });
  });
});
