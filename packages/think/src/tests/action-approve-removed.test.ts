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

  it("does the same after a restart, when the new isolate never offered the action", async () => {
    const name = `approve-removed-cold-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    await (await agent()).useDurablePauseActionForTest();
    await (await agent()).testChat("call pauseAction");
    const [pending] = (await (await agent()).pendingApprovals()) as Array<{
      executionId: string;
    }>;
    expect(pending).toBeDefined();

    // A deploy without the action: the isolate after the reset offers none.
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    expect(
      (
        (await (await agent()).pendingApprovals()) as Array<{
          executionId: string;
        }>
      ).map((approval) => approval.executionId)
    ).toEqual([pending.executionId]);
    const result = (await (
      await agent()
    ).approveExecution(pending.executionId)) as {
      status?: string;
      error?: string;
    };
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/no longer registered/);
    expect(await (await agent()).getDurablePauseExecCount()).toBe(0);
    expect(await (await agent()).pendingApprovals()).toEqual([]);
  });

  it("runs an approval whose action kept its name but lost its gate", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `approve-ungated-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;

    // The app keeps the action but no longer asks for approval.
    await agent.useDurablePauseActionForTest({ ungated: true });
    const result = (await agent.approveExecution(pending.executionId)) as {
      status?: string;
      error?: string;
    };
    expect(result.error ?? "").not.toMatch(/no longer registered/);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  });

  it("keeps no attachment from a paused call approved after its action lost its gate", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `approve-ungated-attach-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({ attachReply: true });
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    await agent.useDurablePauseActionForTest({
      attachReply: true,
      ungated: true
    });
    await agent.approveExecution(pending.executionId);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    expect(JSON.parse(await agent.replyAttachmentsJsonForTest())).toEqual([]);
  });

  it("runs an approved pause with the request that parked it", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `approve-request-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.testChat("call pauseAction");
    const [pending] = (await agent.pendingApprovals()) as Array<{
      executionId: string;
      descriptor: { requestId: string };
    }>;
    expect(pending.descriptor.requestId).not.toBe("");

    await agent.approveExecution(pending.executionId);
    // As on Think: the action sees the parked request's id.
    expect(await agent.durablePauseRunRequestIdForTest()).toBe(
      pending.descriptor.requestId
    );
  });

  it("keeps no attachment from a pause approved while its parking reply still streams", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `approve-mid-reply-attach-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest({ attachReply: true });
    await agent.approveParkedInNextStepForTest();
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    expect(await agent.waitUntilStableForTest()).toBe(true);
    expect(await agent.getDurablePauseExecCount()).toBe(1);
    // As on Think: a durable pause's approved run keeps no attachment,
    // also when the turn that parked it is still the current one.
    expect(JSON.parse(await agent.replyAttachmentsJsonForTest())).toEqual([]);
  });
});
