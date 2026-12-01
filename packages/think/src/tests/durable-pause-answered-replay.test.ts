import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

/**
 * A durable pause approved after its reply went on to answer: the outcome
 * is written in place and nothing is continued. A reset right after that
 * write replays the decision's report; the replay must make the same
 * choice, from the record kept before the write.
 */
type Actions = {
  say(text: string): Promise<void>;
  pendingApprovals(): Promise<Array<{ executionId: string }>>;
  approveExecution(executionId: string): Promise<unknown>;
  failReportAsAnsweredOutcomeIsWrittenForTest(): Promise<void>;
  resetStoredForTest(): Promise<void>;
  modelCallsForTest(): Promise<number>;
  storedOutputForTest(toolCallId: string): Promise<unknown>;
  textAfterCallForTest(toolCallId: string): Promise<string[]>;
  idleForTest(): Promise<boolean>;
};

describe("a durable pause approved after its reply answered, then a reset", () => {
  it("does not continue the answered reply when the decision's report is replayed after the outcome was written", async () => {
    const name = crypto.randomUUID();
    // A reset stub stays broken: each call takes a new one.
    const think = async () =>
      (await getAgentByName(env.ThinkActionsAgent, name)) as unknown as Actions;
    await (await think()).say("pause and charge 5 with a receipt");
    const [pending] = await (await think()).pendingApprovals();
    const calls = await (await think()).modelCallsForTest();

    // The report is cut off right after the outcome is written, before the
    // decision is cleaned up; then the isolate resets for real.
    await (await think()).failReportAsAnsweredOutcomeIsWrittenForTest();
    await (await think()).approveExecution(pending.executionId).catch(() => {});
    await vi.waitFor(
      async () =>
        expect(await (await think()).storedOutputForTest("call-1")).toEqual({
          charged: 5
        }),
      { timeout: 10_000, interval: 50 }
    );
    await (await think()).resetStoredForTest().catch(() => {});

    // The next isolate replays the report.
    await vi.waitFor(
      async () => expect(await (await think()).idleForTest()).toBe(true),
      { timeout: 10_000, interval: 50 }
    );
    // ...and the answered reply is left alone: the model is not asked again
    // (asked, it would park the charge a second time), and nothing waits.
    expect(await (await think()).modelCallsForTest()).toBe(calls);
    expect(await (await think()).pendingApprovals()).toEqual([]);
    const after = await (await think()).textAfterCallForTest("call-1");
    expect(after).not.toContain("Once approved, it runs.");
    expect(after).toContain("The receipt went out.");
  }, 30_000);
});
