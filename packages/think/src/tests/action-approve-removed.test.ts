import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

describe("approving a durable pause whose action was removed", () => {
  it("returns a structured error, runs nothing, and consumes the approval", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `approve-removed-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    expect(pending).toBeDefined();

    // The app no longer offers the action when the approval comes.
    await agent.removeDurablePauseActionForTest();
    const result = (await agent.approveExecution(pending.executionId)) as {
      status?: string;
      error?: string;
    };
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/no longer registered/);
    expect(await agent.getDurablePauseExecCount()).toBe(0);
    expect(await agent.pendingApprovals()).toEqual([]);
  });
});
