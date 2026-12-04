import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { ChatRecoveryTestAgent } from "./worker";

/**
 * R3-identity's upgrade contract for the agent-tool child rows a released
 * version kept (CLOSEOUT 1b). Today the rows stay in their tables, so this is
 * `it.fails`; R3-identity, which carries them onto the child's turn runs and
 * drops the tables, turns it into `it`.
 */
describe("agent-tool child rows a released version left", () => {
  it("inspect as they did, and the release's tables are gone", async () => {
    const agent = await getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      `child-upgrade-${crypto.randomUUID()}`
    );
    await agent.seedReleasedAgentToolChildRowsForTest();
    expect(await agent.upgradedAgentToolChildRowsForTest()).toEqual({
      runs: {
        "released-done": expect.objectContaining({
          status: "completed",
          summary: "done",
          output: "the answer",
          milestones: ["found"]
        }),
        "released-failed": expect.objectContaining({
          status: "error",
          error: "boom"
        }),
        "released-stopped": expect.objectContaining({ status: "aborted" })
      },
      // Every row is a run here: the release's tables are gone.
      tablesLeft: []
    });
  });

  it("are all carried, however many that release left: this version keeps every settled run, so none is dropped", async () => {
    const agent = await getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      `child-upgrade-many-${crypto.randomUUID()}`
    );
    await agent.seedReleasedAgentToolChildRowsForTest();
    await agent.seedOlderReleasedAgentToolRunsForTest(40);
    const all = [
      ...Array.from({ length: 40 }, (_, i) => `older-${i}`),
      "released-done",
      "released-failed",
      "released-stopped"
    ];
    // All 43 inspect, as 43 runs of an agent made on this version would.
    expect(await agent.carriedAgentToolRunsForTest(all)).toEqual(all);
    // A root: the release's tables are gone.
    expect(await agent.releasedAgentToolRowsLeftForTest()).toEqual({});
  });

  it("are all carried in a sub-agent too, which keeps the release's tables, empty", async () => {
    const agent = await getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      `child-upgrade-many-sub-${crypto.randomUUID()}`
    );
    await agent.markStoredAsSubAgentForTest();
    await agent.seedReleasedAgentToolChildRowsForTest();
    await agent.seedOlderReleasedAgentToolRunsForTest(40);
    const all = [
      ...Array.from({ length: 40 }, (_, i) => `older-${i}`),
      "released-done",
      "released-failed",
      "released-stopped"
    ];
    expect(await agent.carriedAgentToolRunsForTest(all)).toEqual(all);
    expect(await agent.releasedAgentToolRowsLeftForTest()).toEqual({
      cf_ai_chat_agent_tool_runs: 0,
      cf_ai_chat_agent_tool_milestones: 0
    });
  });

  it("carry on when one was in flight: its cut-off turn runs as the run's turn", async () => {
    const agent = await getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      `child-upgrade-live-${crypto.randomUUID()}`
    );
    const result = await agent.inFlightAgentToolRunAcrossUpgradeForTest();
    expect(result.keptForItsTurn).toBe(true);
    expect(result.beforeItsTurn).toBe("running");
    expect(result.status).toBe("completed");
    expect(result.summary).toBeTruthy();
    // Carried with its turn: the release's tables are gone.
    expect(result.tablesLeft).toEqual([]);
    // Its reply's stream is kept for the parent, as any agent-tool run's.
    expect(result.chunks).toBeGreaterThan(0);
  });

  it("end, not stay running, when the app declines to recover its turn", async () => {
    const agent = await getAgentByName(
      env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
      `child-upgrade-declined-${crypto.randomUUID()}`
    );
    const result = await agent.inFlightAgentToolRunAcrossUpgradeForTest(true);
    expect(result.status).toBe("error");
    // Carried with its turn: the release's tables are gone.
    expect(result.tablesLeft).toEqual([]);
  });
});
