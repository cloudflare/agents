import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

describe("a durable pause the conversation moved past", () => {
  it("stays approvable through three later turns and a reset, then runs once and gets its reply", async () => {
    const name = `dp-later-turns-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    await (await agent()).keepDurablePauseActionForTest();
    expect((await (await agent()).testChat("call pauseAction")).done).toBe(
      true
    );
    const [parked] = JSON.parse(
      await (await agent()).pendingApprovalsForTest()
    ) as Array<{ executionId: string }>;
    expect(parked?.executionId).toBeTruthy();

    for (const question of ["one", "two", "three"]) {
      expect((await (await agent()).testChat(question)).done).toBe(true);
    }
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    // Still pending, and the paused call still holds its placeholder.
    expect(
      (
        JSON.parse(await (await agent()).pendingApprovalsForTest()) as Array<{
          executionId: string;
        }>
      ).map((approval) => approval.executionId)
    ).toEqual([parked.executionId]);
    const before = (await (await agent()).getMessages()) as UIMessage[];

    expect(
      await (await agent()).approveExecutionForTest(parked.executionId)
    ).toBe("paused-exec: hello");

    const after = (await (await agent()).getMessages()) as UIMessage[];
    const call = after
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "dp1") as
      | { state?: string; output?: unknown }
      | undefined;
    expect(call).toMatchObject({
      state: "output-available",
      output: "paused-exec: hello"
    });
    // The action ran once.
    expect(await (await agent()).durablePauseRunsKeptForTest()).toBe(1);
    // A person's decision gets its reply, though the conversation moved
    // on: one continuation, stored as its own message after the others.
    await vi.waitFor(
      async () =>
        expect(
          ((await (await agent()).getMessages()) as UIMessage[]).length
        ).toBe(before.length + 1),
      { timeout: 10_000, interval: 50 }
    );
    const settled = (await (await agent()).getMessages()) as UIMessage[];
    expect(
      settled.slice(0, before.length).map((message) => message.id)
    ).toEqual(before.map((message) => message.id));
    expect(settled.at(-1)?.role).toBe("assistant");
    expect(JSON.parse(await (await agent()).pendingApprovalsForTest())).toEqual(
      []
    );
  }, 40_000);

  it("is dropped at the next start once it is older than actionPendingApprovalTtlMs", async () => {
    const name = `dp-ttl-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    await (await agent()).keepDurablePauseActionForTest();
    await (await agent()).keepActionPendingApprovalTtlForTest(1);
    expect((await (await agent()).testChat("call pauseAction")).done).toBe(
      true
    );
    const [parked] = JSON.parse(
      await (await agent()).pendingApprovalsForTest()
    ) as Array<{ executionId: string }>;
    expect(parked?.executionId).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 5));

    await (await agent()).resetIsolateForTest().catch(() => undefined);

    expect(JSON.parse(await (await agent()).pendingApprovalsForTest())).toEqual(
      []
    );
    expect(
      await (await agent()).approveExecutionForTest(parked.executionId)
    ).toMatchObject({ status: "error" });
    expect(await (await agent()).durablePauseRunsKeptForTest()).toBe(0);
  }, 40_000);

  it("continues an approval on the latest reply with no empty step left where the waiting text was", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `dp-one-step-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    const [parked] = JSON.parse(
      await agent.pendingApprovalsForTest()
    ) as Array<{
      executionId: string;
    }>;
    await agent.approveExecutionForTest(parked.executionId);
    // The continuation's answer is stored (on Think it may start after the
    // approval returns).
    let replies: UIMessage[] = [];
    await vi.waitFor(
      async () => {
        replies = ((await agent.getMessages()) as UIMessage[]).filter(
          (message) => message.role === "assistant"
        );
        expect(replies.at(-1)?.parts.at(-1)?.type).toBe("text");
        expect(await agent.waitUntilStableForTest()).toBe(true);
      },
      { timeout: 10_000, interval: 50 }
    );
    // One step per model call: no step-start that opens nothing.
    for (const reply of replies) {
      const types = reply.parts.map((part) => part.type);
      expect(
        types.some(
          (type, at) => type === "step-start" && types[at + 1] === "step-start"
        )
      ).toBe(false);
    }
  }, 40_000);

  it("writes an approval that comes while the parking reply streams as soon as that reply is stored", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `dp-approve-mid-reply-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.approveParkedInNextStepForTest();
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    // Within moments of the reply's end, as on Think: not after a retry.
    await vi.waitFor(
      async () => {
        const call = ((await agent.getMessages()) as UIMessage[])
          .flatMap((message) => message.parts)
          .find((part) => "toolCallId" in part && part.toolCallId === "dp1") as
          | { output?: unknown }
          | undefined;
        expect(call?.output).toBe("paused-exec: hello");
      },
      { timeout: 3_000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(1);
  }, 20_000);

  it("writes both outcomes of two pauses in one reply approved while it streams", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `dp-two-mid-reply-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.twoPausesApprovedMidReplyForTest();
    expect((await agent.testChat("call pauseAction")).done).toBe(true);
    await vi.waitFor(
      async () => {
        const outputs = Object.fromEntries(
          ((await agent.getMessages()) as UIMessage[])
            .flatMap((message) => message.parts)
            .filter(
              (part) =>
                "toolCallId" in part &&
                (part.toolCallId === "dp1" || part.toolCallId === "dp2")
            )
            .map((part) => [
              (part as { toolCallId: string }).toolCallId,
              (part as { output?: unknown }).output
            ])
        );
        expect(outputs).toEqual({
          dp1: "paused-exec: hello",
          dp2: "paused-exec: again"
        });
      },
      { timeout: 5_000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(2);
  }, 20_000);
});
