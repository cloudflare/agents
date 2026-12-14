import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import { describe, expect, it } from "vitest";

/**
 * An app that audits approvals through observability hears a durable pause
 * being created and then decided: `action:pause:approved` once the approved
 * call has run, `action:pause:rejected` when it is turned down.
 */
describe("a durable pause's decision is published", () => {
  async function parked(name: string) {
    const agent = await getAgentByName(env.ThinkToolsTestAgent, name);
    await agent.useDurablePauseActionForTest();
    const events: Array<{ type: string; payload: Record<string, unknown> }> =
      [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.name === name && event.type.startsWith("action:pause:")) {
        events.push({
          type: event.type,
          payload: event.payload as Record<string, unknown>
        });
      }
    });
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    expect(pending).toBeDefined();
    return { agent, events, unsubscribe, executionId: pending.executionId };
  }

  it("says approved, with the action and the execution, once the approved call has run", async () => {
    const { agent, events, unsubscribe, executionId } = await parked(
      `pause-approved-${crypto.randomUUID()}`
    );
    try {
      await agent.approveExecution(executionId);
      expect(await agent.getDurablePauseExecCount()).toBe(1);
      expect(events.map((event) => event.type)).toEqual([
        "action:pause:created",
        "action:pause:approved"
      ]);
      expect(events[1].payload).toMatchObject({
        action: "pauseAction",
        executionId
      });
    } finally {
      unsubscribe();
    }
  });

  it("says rejected, and runs nothing", async () => {
    const { agent, events, unsubscribe, executionId } = await parked(
      `pause-rejected-${crypto.randomUUID()}`
    );
    try {
      await agent.rejectExecution(executionId, "not today");
      expect(await agent.getDurablePauseExecCount()).toBe(0);
      expect(events.map((event) => event.type)).toEqual([
        "action:pause:created",
        "action:pause:rejected"
      ]);
      expect(events[1].payload).toMatchObject({
        action: "pauseAction",
        executionId
      });
    } finally {
      unsubscribe();
    }
  });

  it("does not say approved for an action that is no longer registered: nothing ran", async () => {
    const { agent, events, unsubscribe, executionId } = await parked(
      `pause-removed-${crypto.randomUUID()}`
    );
    try {
      await agent.removeDurablePauseActionForTest();
      await agent.approveExecution(executionId);
      expect(events.map((event) => event.type)).toEqual([
        "action:pause:created"
      ]);
    } finally {
      unsubscribe();
    }
  });
});
