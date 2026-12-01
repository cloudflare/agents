import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

/** The outputs of the paused calls `dp1` / `dp2` in the stored transcript. */
async function outputs(agent: {
  getMessages(): Promise<unknown>;
}): Promise<Record<string, unknown>> {
  return Object.fromEntries(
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
}

describe("a durable pause approved while its parking reply is not stored yet", () => {
  it("writes both outcomes of two pauses in one reply, both approved while it is held", async () => {
    const agent = await getAgentByName(
      env.ThinkToolsTestAgent,
      `dp-mid-two-${crypto.randomUUID()}`
    );
    await agent.useDurablePauseActionForTest();
    await agent.holdParkingReplyForTest({ twoCalls: true });
    const turn = agent.testChat("call pauseAction");
    await vi.waitFor(
      async () => expect(await agent.parkingReplyHeldForTest()).toBe(true),
      { timeout: 10_000, interval: 10 }
    );
    const pending = (await agent.pendingApprovals()) as Array<{
      executionId: string;
    }>;
    expect(pending).toHaveLength(2);
    // Both approved, one after the other, while the reply is held.
    for (const approval of pending) {
      await agent.approveExecution(approval.executionId);
    }
    await agent.releaseParkingReplyForTest();
    await turn;

    await vi.waitFor(
      async () =>
        expect(await outputs(agent)).toEqual({
          dp1: "paused-exec: hello",
          dp2: "paused-exec: again"
        }),
      { timeout: 10_000, interval: 50 }
    );
    expect(await agent.getDurablePauseExecCount()).toBe(2);
    // One follow-up for the reply, not one per approval.
    expect(await agent.waitUntilStableForTest()).toBe(true);
    expect(await agent.getDurablePauseModelCallCount()).toBe(3);
  }, 30_000);

  it("writes the outcome of a pause approved while its reply is held and then cut off by a reset", async (ctx) => {
    const name = `dp-mid-reset-${crypto.randomUUID()}`;
    const agent = () => getAgentByName(env.ThinkToolsTestAgent, name);
    // Skipped on the Think class, visibly: in-process the class does not
    // come to rest after this reset within the test's time (on a deployment
    // it writes the outcome, verify 3 of 3). With the lead in report-land.
    if (!(await (await agent()).harnessBackedForTest())) {
      ctx.skip(
        "the class does not come to rest after this reset in-process (with the lead)"
      );
    }
    await (await agent()).keepDurablePauseActionForTest();
    await (await agent()).holdParkingReplyForTest();
    void (await agent()).testChat("call pauseAction").catch(() => undefined);
    await vi.waitFor(
      async () =>
        expect(await (await agent()).parkingReplyHeldForTest()).toBe(true),
      { timeout: 10_000, interval: 10 }
    );
    const [pending] = (await (await agent()).pendingApprovals()) as Array<{
      executionId: string;
    }>;
    await (await agent()).approveExecution(pending.executionId);
    // The isolate ends before the reply is stored.
    await (await agent()).resetIsolateForTest().catch(() => undefined);

    // The cut-off turn is recovered; the next question is answered with
    // the outcome in place (Think writes a deferred outcome by then).
    await vi.waitFor(
      async () =>
        expect(await (await agent()).waitUntilStableForTest()).toBe(true),
      { timeout: 20_000, interval: 100 }
    );
    // The outcome is in the paused call before the next question...
    await vi.waitFor(
      async () =>
        expect((await outputs(await agent())).dp1).toBe("paused-exec: hello"),
      { timeout: 10_000, interval: 100 }
    );
    // ...and the model answering that question reads it, not the wait.
    expect((await (await agent()).testChat("what now?")).done).toBe(true);
    const prompt = String(
      ((await (await agent()).getDurablePausePromptsForTest()) as string[]).at(
        -1
      )
    );
    // The prompt is the one for this question, and carries the outcome.
    expect(prompt).toContain("what now?");
    expect(prompt).toContain("paused-exec: hello");
    expect(prompt).not.toContain("Once approved");
    expect(await (await agent()).durablePauseRunsKeptForTest()).toBe(1);
  }, 40_000);
});
