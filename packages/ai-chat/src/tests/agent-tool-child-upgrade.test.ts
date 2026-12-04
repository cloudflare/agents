import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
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

  // More than two pages of the carry (it reads 200 runs at a time).
  const MANY = 450;
  const all = [
    ...Array.from({ length: MANY }, (_, i) => `older-${i}`),
    "released-done",
    "released-failed",
    "released-stopped"
  ];
  const upgradedWithMany = async (asSubAgent: boolean) => {
    const name = `child-upgrade-many-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = () =>
      getAgentByName(
        env.ChatRecoveryTestAgent as unknown as DurableObjectNamespace<ChatRecoveryTestAgent>,
        name
      );
    await (
      await agent()
    )
      .leaveReleasedAgentToolRunsForTest(MANY, asSubAgent)
      .catch(() => {});
    return agent;
  };

  it("are all carried at the first start after the upgrade, however many that release left: this version keeps every settled run, so none is dropped", async () => {
    const agent = await upgradedWithMany(false);
    // All inspect, as that many runs of an agent made on this version would.
    await vi.waitFor(
      async () => {
        expect(
          await (await agent()).inspectableAgentToolRunsForTest(all)
        ).toHaveLength(all.length);
      },
      { timeout: 20_000, interval: 200 }
    );
    // A root: the release's tables are gone.
    expect(await (await agent()).releasedAgentToolRowsLeftForTest()).toEqual(
      {}
    );
  }, 40_000);

  it("are all carried in a sub-agent too, which keeps the release's tables, empty", async () => {
    const agent = await upgradedWithMany(true);
    await vi.waitFor(
      async () => {
        expect(
          await (await agent()).inspectableAgentToolRunsForTest(all)
        ).toHaveLength(all.length);
      },
      { timeout: 20_000, interval: 200 }
    );
    expect(await (await agent()).releasedAgentToolRowsLeftForTest()).toEqual({
      cf_ai_chat_agent_tool_runs: 0,
      cf_ai_chat_agent_tool_milestones: 0
    });
  }, 40_000);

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
