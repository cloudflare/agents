import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { ThinkRecoveryTestAgent } from "./agents/think-session";

/**
 * The upgrade contract for the agent-tool child rows think@0.24.0 kept in
 * `cf_agent_tool_child_runs` and `cf_agent_tool_milestones`: at its next
 * start Think carries them, so each run inspects as it did (a completed
 * one with its summary, output and milestones; a failed one with its
 * error; a stopped one as aborted), and the released table is emptied.
 */
describe("agent-tool child rows a released version left", () => {
  it("inspect as they did, and the released table stays, emptied", async () => {
    const name = `child-upgrade-${crypto.randomUUID()}`;
    const stub = () =>
      getAgentByName(
        env.ThinkRecoveryTestAgent as unknown as DurableObjectNamespace<ThinkRecoveryTestAgent>,
        name
      );
    await (await stub()).seedReleasedAgentToolChildRowsForTest();
    // The upgrade is a start over those rows: end this isolate, so the
    // next call starts the agent again.
    await (await stub()).resetIsolateForTest().catch(() => {});
    expect(await (await stub()).upgradedAgentToolChildRowsForTest()).toEqual({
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
      // The table stays, emptied: the release reads it after a rollback.
      tablesLeft: expect.arrayContaining(["cf_agent_tool_child_runs"])
    });
  });
});
