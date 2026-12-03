import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "../index";

/**
 * The one-hit migration of the released version's agent-tool rows (unit
 * M3). The fixtures seed `cf_agent_tool_runs` as the release wrote it and
 * carry it; after the migration the table is gone, and what it held is
 * here once (the carry's own tests say how each row is carried).
 */
describe("the migration of the released version's agent-tool rows", () => {
  it("leaves no released table once the awaited rows are carried", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `m3-awaited-${crypto.randomUUID()}`
    );
    const { reissued, tableLeft, childStarts } =
      await agent.carryForwardSettledReleasedRowsForTest();

    // Carried: a re-issue of a settled run returns its stored result and
    // does not run the child again.
    expect(childStarts).toBe(0);
    expect(reissued["released-completed"]).toEqual({
      status: "completed",
      summary: "done"
    });
    // The same storage as an object born on this version.
    expect(tableLeft).toBe(false);
  });

  it("leaves no released table once the detached rows are carried", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `m3-detached-${crypto.randomUUID()}`
    );
    await agent.seedReleasedDetachedRowsForTest();
    const { statuses, tableLeft } =
      await agent.carryForwardReleasedDetachedForTest();

    expect(statuses["released-delivered"]).toBe("completed");
    expect(statuses["released-owed"]).toBe("running");
    expect(tableLeft).toBe(false);
  });

  it("keeps a delivered detached run whose output is too large for a run's record", async () => {
    const agent = await getAgentByName(
      env.TestAgentToolReplayAgent,
      `m3-big-delivered-${crypto.randomUUID()}`
    );
    const { status, keptBytes, tableLeft } =
      await agent.carryOversizedDeliveredDetachedRowForTest();

    // The run is here, settled, with its whole output (as its input).
    expect(status).toBe("completed");
    expect(keptBytes).toBeGreaterThan(1_200_000);
    expect(tableLeft).toBe(false);
  });
});
