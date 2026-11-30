import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";

/**
 * `reportProgress` from inside a child's agent-tool turn, through public
 * behaviour: the child's run keeps the last progress and every milestone,
 * and the parent forwards the run's reply to its clients.
 */
describe("Think — reportProgress in an agent-tool run", () => {
  it("is kept on the child's run, which its parent follows to the end", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    const runId = crypto.randomUUID();
    const { status, chunkTypes, inspection } =
      await parent.runChildForTest(runId);

    expect(status).toBe("completed");
    // The frames are sent as they come and not stored: a parent that was
    // already following the run forwards them, one that attached later
    // reads them from the run, below.
    expect(chunkTypes).toContain("text-delta");
    expect(inspection).toMatchObject({
      status: "completed",
      progress: { message: "half way", fraction: 0.5 },
      milestones: [{ name: "indexed", data: { files: 3 } }]
    });
  });
});

describe("Think — an app's broadcast override", () => {
  it("is handed a turn's reply frames, with no tab connected", async () => {
    const agent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    expect(await agent.replyFramesBroadcastForTest()).toBeGreaterThan(0);
  });
});

describe("Think — a turn stopped while its child runs as a tool", () => {
  it("stops the child's run as a plain abort, with no text of its own", async () => {
    const parent = await getAgentByName(
      env.ThinkProgressParent,
      crypto.randomUUID()
    );
    expect(await parent.stopTurnWithChildRunningForTest()).toMatchObject({
      status: "aborted",
      error: "The operation was aborted"
    });
  }, 20_000);
});
