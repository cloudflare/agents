import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import { Think } from "../think";

/** The released Think class is the one under test (not the harness-backed). */
const classThink = !String(
  (Think.prototype as unknown as Record<string, unknown>)._setupProtocolHandlers
).includes("not supported by the harness-backed Think");

/**
 * The harness-backed Think keeps a decision's run until its report has run
 * to the end: the outcome written, the reply continued. Once it has, a
 * restart finds nothing to report again: the reply was continued once.
 *
 * (A reset BETWEEN the write and the continuation has no public seam: the
 * continuation's choice is kept on the run before the write, and its
 * operation id is the execution's, so a replayed report starts it once.)
 */
type Actions = {
  say(text: string): Promise<void>;
  pendingApprovals(): Promise<Array<{ executionId: string }>>;
  approveExecution(executionId: string): Promise<unknown>;
  resetStoredForTest(): Promise<void>;
  decisionRunsKeptForTest(): Promise<number>;
  modelCallsForTest(): Promise<number>;
  storedOutputForTest(toolCallId: string): Promise<unknown>;
  textAfterCallForTest(toolCallId: string): Promise<string[]>;
  idleForTest(): Promise<boolean>;
};

describe("a durable pause approved after its reply answered, then a restart", () => {
  // The rule (the reply continues after each approval) is the harness-backed
  // Think's until the flip; the decision's run is its own too.
  it.skipIf(classThink)(
    "continues the answered reply once, and a restart after it continues nothing more",
    async () => {
      const name = crypto.randomUUID();
      // A reset stub stays broken: each call takes a new one.
      const think = async () =>
        (await getAgentByName(
          env.ThinkActionsAgent,
          name
        )) as unknown as Actions;
      await (await think()).say("pause and charge 5 with a receipt");
      const [pending] = await (await think()).pendingApprovals();
      const calls = await (await think()).modelCallsForTest();

      expect(
        await (await think()).approveExecution(pending.executionId)
      ).toEqual({ charged: 5 });
      // The report has run to its end: no decision run is kept.
      await vi.waitFor(
        async () =>
          expect(await (await think()).decisionRunsKeptForTest()).toBe(0),
        { timeout: 10_000, interval: 50 }
      );
      await vi.waitFor(
        async () => expect(await (await think()).idleForTest()).toBe(true),
        { timeout: 10_000, interval: 50 }
      );
      // Continued once, with the outcome in view.
      expect(await (await think()).modelCallsForTest()).toBe(calls + 1);
      const after = await (await think()).textAfterCallForTest("call-1");
      expect(after).not.toContain("Once approved, it runs.");
      expect(after).toContain("The receipt went out.");
      expect(after.join("")).toContain("continued with 5");

      // A restart replays nothing: no run is kept to report again.
      await (await think()).resetStoredForTest().catch(() => {});
      await vi.waitFor(
        async () => expect(await (await think()).idleForTest()).toBe(true),
        { timeout: 10_000, interval: 50 }
      );
      expect(await (await think()).modelCallsForTest()).toBe(calls + 1);
      expect(await (await think()).pendingApprovals()).toEqual([]);
      expect(await (await think()).storedOutputForTest("call-1")).toEqual({
        charged: 5
      });
    },
    30_000
  );
});
